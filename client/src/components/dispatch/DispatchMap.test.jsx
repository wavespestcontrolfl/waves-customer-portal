// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: true }),
  GoogleMap: ({ children }) => <div data-testid="map">{children}</div>,
  Marker: () => null,
}));

import PageSwipe from '../admin/PageSwipe';
import DispatchMap from './DispatchMap';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps a sideways finger on the map for the map, not the page swipe', () => {
  vi.stubGlobal('innerWidth', 390);
  const openSection = vi.fn();
  render(
    <PageSwipe sections={['board', 'schedule']} active="board" onSelect={openSection}>
      <p>Roster</p>
      <DispatchMap techs={[]} jobs={[]} selectedTechId={null} onSelectTech={() => {}} />
    </PageSwipe>,
  );
  const swipe = (target) => {
    fireEvent.touchStart(target, { touches: [{ clientX: 300, clientY: 300 }] });
    fireEvent.touchMove(target, { touches: [{ clientX: 100, clientY: 300 }], cancelable: true });
    fireEvent.touchEnd(target, { touches: [] });
  };
  swipe(screen.getByTestId('map'));
  expect(openSection).not.toHaveBeenCalled();
  swipe(screen.getByText('Roster'));
  expect(openSection).toHaveBeenCalledWith('schedule');
});
