// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EquipmentPage from './EquipmentPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const ok = (body) => ({ ok: true, json: async () => body });

const NESTED_TOOL = {
  id: 'e1',
  name: 'Backpack sprayer',
  category: 'sprayer',
  status: 'active',
  assigned_vehicle_id: null,
  assigned_tech_name: 'Unassigned',
  specs: {
    capacity: '4 gal',
    psi: 45,
    cordless: true,
    tips: ['flat fan', 'pin stream'],
    orders: { amazon: 'A', home_depot: 'B', sprayer_depot: 'C' },
  },
};

const JSON_STRING_TOOL = {
  id: 'e2',
  name: 'Handheld duster',
  category: 'tool',
  status: 'active',
  assigned_vehicle_id: null,
  assigned_tech_name: 'Unassigned',
  specs: JSON.stringify({
    tank_gal: 2,
    orders: { amazon: 'https://example.com/item' },
  }),
};

const BAD_JSON_TOOL = {
  id: 'e3',
  name: 'Legacy spreader',
  category: 'spreader',
  status: 'active',
  assigned_vehicle_id: null,
  assigned_tech_name: 'Unassigned',
  specs: '{malformed json',
};

function installFetch(items) {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const u = String(url);
    if (u.includes('/admin/timetracking/technicians')) return ok({ technicians: [] });
    if (u.includes('/admin/equipment/kit-keys')) return ok({ enabled: true, keys: [] });
    if (u.includes('/equipment/equipment')) return ok({ equipment: items });
    return ok({});
  }));
}

function mountAssets() {
  render(
    <MemoryRouter initialEntries={['/?tab=assets']}>
      <Routes>
        <Route element={<Outlet context={{ user: { role: 'admin' } }} />}>
          <Route path="/" element={<EquipmentPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

// The row, opened: its details and Edit show after a tap.
const cardOf = (name) => {
  const row = screen.getByText(name).closest('li');
  const closed = within(row).queryByRole('button', { expanded: false });
  if (closed) fireEvent.click(closed);
  return row;
};

let errorSpy;

beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Assets tab specs rendering', () => {
  it('renders nested objects, arrays, scalars, JSON strings, and malformed JSON safely as wrapping plain text', async () => {
    installFetch([NESTED_TOOL, JSON_STRING_TOOL, BAD_JSON_TOOL]);
    mountAssets();

    await screen.findByText('Backpack sprayer');

    const nestedCard = within(cardOf('Backpack sprayer'));
    const fact = (card, label) => card.getByText(label).nextSibling;
    expect(fact(nestedCard, 'Orders')).toHaveTextContent('amazon: A, home depot: B, sprayer depot: C');
    expect(fact(nestedCard, 'Orders')).toHaveClass('[overflow-wrap:anywhere]');
    expect(fact(nestedCard, 'Tips')).toHaveTextContent('flat fan, pin stream');
    expect(fact(nestedCard, 'Capacity')).toHaveTextContent('4 gal');
    expect(fact(nestedCard, 'PSI')).toHaveTextContent('45');
    expect(fact(nestedCard, 'Cordless')).toHaveTextContent('Yes');
    expect(nestedCard.queryAllByRole('link')).toHaveLength(0);

    const jsonCard = within(cardOf('Handheld duster'));
    expect(fact(jsonCard, 'Tank gal')).toHaveTextContent('2');
    expect(fact(jsonCard, 'Orders')).toHaveTextContent('amazon: https://example.com/item');
    expect(jsonCard.queryAllByRole('link')).toHaveLength(0);

    const badJsonCard = within(cardOf('Legacy spreader'));
    expect(badJsonCard.getByText('Legacy spreader')).toBeInTheDocument();
    expect(badJsonCard.queryByText(/malformed/i)).not.toBeInTheDocument();

    expect(errorSpy).not.toHaveBeenCalled();
  });
});
