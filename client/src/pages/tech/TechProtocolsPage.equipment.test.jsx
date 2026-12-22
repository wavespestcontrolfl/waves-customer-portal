// @vitest-environment jsdom
// The Equipment tab renders the seeded checklist shape
// ([{ category, items: [{ item, required, note }] }]) as grouped lines. It
// used to look for `label` / `name` on each group and print raw JSON.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/adminAuth', () => ({ getAdminAuthToken: () => 'test-token' }));

import TechProtocolsPage, { checklistGroups } from './TechProtocolsPage';

const ok = (body) => ({ ok: true, json: async () => body });
const CHECKLIST = {
  id: 'c1', service_line: 'termite', service_type: 'Termite Inspection / Treatment',
  checklist_items: [
    { category: 'Inspection', items: [{ item: 'Moisture meter', required: true }, { item: 'Foam drill kit', required: false, note: 'Treatment visits only' }] },
    'Flashlight',
  ],
};

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const u = String(url);
    if (u.includes('/api/admin/protocols/equipment')) return ok({ checklists: [CHECKLIST] });
    return ok({ photos: [], scripts: [] });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TechProtocolsPage equipment tab', () => {
  it('renders each checklist group with its items, marking optional ones', async () => {
    render(<MemoryRouter><TechProtocolsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Equipment/ }));
    expect(await screen.findByText('Moisture meter')).toBeInTheDocument();
    expect(screen.getByText('Inspection')).toBeInTheDocument();
    expect(screen.getByText('Foam drill kit').closest('li')).toHaveTextContent('(optional)');
    expect(screen.getByText('Treatment visits only')).toBeInTheDocument();
    expect(screen.getByText('Moisture meter').closest('li')).not.toHaveTextContent('(optional)');
    // An older flat row never said whether the item was optional; the page must not say so either.
    expect(screen.getByText('Flashlight').closest('li')).not.toHaveTextContent('(optional)');
    expect(screen.queryByText(/"category"/)).not.toBeInTheDocument();
  });

  it('goes from a filled Equipment list back to the ID guide without drawing one as the other', async () => {
    const photo = { id: 'p1', subject: 'chinch-bug', name: 'Fixture Bug', caption: null, looksLike: [], confusedWith: [], handCheck: null, protocolTerm: null, photoUrl: 'https://photos.example/p1.jpg' };
    global.fetch.mockImplementation(async (url) => ok(String(url).includes('/equipment') ? { checklists: [CHECKLIST] } : { photos: [photo] }));
    render(<MemoryRouter><TechProtocolsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Equipment/ }));
    await screen.findByText('Moisture meter');
    fireEvent.click(screen.getByRole('button', { name: 'ID Guide' }));
    expect(await screen.findAllByText('Fixture Bug')).not.toHaveLength(0);
    expect(screen.queryByText('Moisture meter')).not.toBeInTheDocument();
  });

  it('includes a Rodent filter chip that requests the rodent equipment checklist', async () => {
    render(<MemoryRouter><TechProtocolsPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Equipment/ }));
    await screen.findByText('Moisture meter');
    expect(screen.getByRole('button', { name: 'All', pressed: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Rodent', pressed: false }));
    expect(screen.getByRole('button', { name: 'Rodent', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'All', pressed: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Equipment', pressed: true })).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/admin/protocols/equipment?service_line=rodent'),
      expect.any(Object),
    );
  });
});

describe('checklistGroups', () => {
  it('keeps older flat rows readable and drops empty entries', () => {
    expect(checklistGroups(['Flashlight', { label: 'Probe' }, { name: 'Ladder', required: true }, null])).toEqual([
      { category: '', items: [{ item: 'Flashlight', required: undefined, note: '' }] },
      { category: '', items: [{ item: 'Probe', required: undefined, note: '' }] },
      { category: '', items: [{ item: 'Ladder', required: true, note: '' }] },
    ]);
    expect(checklistGroups('not a list')).toEqual([]);
  });
});
