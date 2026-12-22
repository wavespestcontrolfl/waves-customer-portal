// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminFetch } from '../utils/admin-fetch';
import { StationMarkingStep } from '../pages/admin/SchedulePage';

vi.mock('../utils/admin-fetch', async (load) => ({ ...(await load()), adminFetch: vi.fn() }));

const MAP = { available: true, image: { url: 'https://maps.example/x.png', center: { lat: 27.36, lng: -82.38 }, zoom: 20 } };
const OUTLINE = {
  available: true,
  points: [[0.3, 0.25], [0.52, 0.25], [0.52, 0.55], [0.3, 0.55], [0.3, 0.25]].map(([x, y]) => ({ x, y })),
  feetPerNormX: 278.4, feetPerNormY: 147.9, maxSpacingFt: 20, minStations: 8,
};

function Harness({ initial = [], onAdd = () => {}, ...props }) {
  const [stations, setStations] = useState(initial);
  return (
    <StationMarkingStep
      map={MAP}
      stations={stations}
      statuses={{}}
      onAddStation={(pt) => {
        onAdd(pt);
        setStations((prev) => [...prev, { key: `new-${prev.length + 1}`, id: null, number: prev.length + 1, shape: { type: 'circle', ...pt, r: 0.035 } }]);
      }}
      onMoveStation={(key, pt) => setStations((prev) => prev.map((s) => (s.key === key ? { ...s, shape: { ...s.shape, ...pt } } : s)))}
      onSetStatus={() => {}}
      onRemoveStation={(key) => setStations((prev) => prev.filter((s) => s.key !== key))}
      {...props}
    />
  );
}
const spots = () => screen.queryAllByTestId('station-spot');

beforeEach(() => { adminFetch.mockReset().mockResolvedValue(OUTLINE); });
afterEach(cleanup);

describe('termite station placement plan on the marking map', () => {
  it('suggests spots without marking any station, then marks them all in one tap', async () => {
    const onAdd = vi.fn();
    render(<Harness onAdd={onAdd} />);
    const all = await screen.findByRole('button', { name: /^All \d+ are in where shown$/ });
    const count = spots().length;
    expect(count).toBeGreaterThanOrEqual(8);
    expect(onAdd).not.toHaveBeenCalled();
    expect(screen.getByText('0 pinned')).toBeInTheDocument();
    fireEvent.click(all);
    expect(onAdd).toHaveBeenCalledTimes(count);
    expect(spots()).toHaveLength(0);
    expect(screen.getByText(/Within the 20 ft label maximum/)).toBeInTheDocument();
  });

  it('turns one tapped spot into a station', async () => {
    const onAdd = vi.fn();
    const { container } = render(<Harness onAdd={onAdd} />);
    await screen.findByRole('button', { name: /are in where shown/ });
    const count = spots().length;
    const svg = container.querySelector('svg');
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 340 });
    const circle = spots()[2].querySelector('circle');
    const at = { bubbles: true, clientX: Number(circle.getAttribute('cx')), clientY: Number(circle.getAttribute('cy')) };
    fireEvent(svg, new MouseEvent('pointerdown', at));
    fireEvent(svg, new MouseEvent('pointerup', at));
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(spots()).toHaveLength(count - 1);
    expect(screen.getByText(new RegExp(`^1 of ${count} stations in`))).toBeInTheDocument();
  });

  it('plans around damp spots the technician marks, and marks no station while doing so', async () => {
    const onAdd = vi.fn();
    const { container } = render(<Harness onAdd={onAdd} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark damp spots first' }));
    const svg = container.querySelector('svg');
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 340 });
    const tap = (x, y) => ['pointerdown', 'pointerup'].forEach((type) => fireEvent(svg, new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })));
    const xs = () => spots().map((s) => s.querySelector('circle').getAttribute('cx')).join();
    const before = xs();
    tap(270, 85);
    expect(screen.getAllByTestId('moisture-mark')).toHaveLength(1);
    expect(xs()).not.toBe(before);
    tap(20, 20);
    expect(screen.getByText(/too far from the house/)).toBeInTheDocument();
    expect(screen.getAllByTestId('moisture-mark')).toHaveLength(1);
    tap(270, 85);
    expect(screen.queryAllByTestId('moisture-mark')).toHaveLength(0);
    expect(xs()).toBe(before);
    expect(onAdd).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Done, \d+ stations planned$/ }));
    expect(screen.getByRole('button', { name: /^All \d+ are in where shown$/ })).toBeInTheDocument();
  });

  it('suggests nothing for stations already on record, and warns on a gap over 20 ft', async () => {
    const at = (cx, cy, n) => ({ key: `s${n}`, id: `s${n}`, number: n, shape: { type: 'circle', cx, cy, r: 0.035 } });
    render(<Harness initial={[at(0.29, 0.24, 1), at(0.53, 0.56, 2)]} />);
    expect(await screen.findByText(/The label maximum is 20 ft/)).toBeInTheDocument();
    expect(spots()).toHaveLength(0);
  });

  it('shows nothing when the plan is off or the program is rodent', async () => {
    adminFetch.mockResolvedValue({ available: false, reason: 'disabled' });
    const { unmount } = render(<Harness />);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /are in where shown/ })).toBeNull();
    unmount();
    adminFetch.mockClear();
    render(<Harness program="rodent" />);
    expect(adminFetch).not.toHaveBeenCalled();
  });
});
