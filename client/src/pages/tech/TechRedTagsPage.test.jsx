// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import TechRedTagsPage from './TechRedTagsPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/today/red-tags" element={<TechRedTagsPage />} />
        <Route path="/admin/today/red-tag/:code" element={<TechRedTagsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('TechRedTagsPage', () => {
  test('QR scan route loads via GET only and posts only on explicit Confirm tap', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(async (url, opts) => {
      if (!opts?.method || opts.method === 'GET') {
        return {
          ok: true,
          json: async () => ({
            tag: {
              id: 't-1',
              tagCode: 'T2-CROSSCHECK-1',
              technicianName: 'Tech One',
              productName: 'LESCO Crosscheck Plus',
              packQuantity: 1,
              packUnit: 'gal',
              packLabel: '1 gal jug',
              branchLabel: 'SiteOne Sarasota #9',
              state: 'on_bottle',
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          status: 'pulled',
          alreadyQueued: false,
          tag: {
            id: 't-1',
            tagCode: 'T2-CROSSCHECK-1',
            technicianName: 'Tech One',
            productName: 'LESCO Crosscheck Plus',
            packQuantity: 1,
            packUnit: 'gal',
            packLabel: '1 gal jug',
            branchLabel: 'SiteOne Sarasota #9',
            state: 'pulled',
          },
        }),
      };
    });

    renderAt('/admin/today/red-tag/T2-CROSSCHECK-1');
    const btn = await screen.findByRole('button', { name: 'Confirm Opened Spare (Reorder 1)' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.method).toBeUndefined();

    fireEvent.click(btn);
    expect(await screen.findByText('Red tag pulled. Reorder queued.')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]?.method).toBe('POST');
  });

  test('renders 5-day cooldown confirmation prompt before reordering again', async () => {
    const fetchMock = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          tag: { id: 't-2', tagCode: 'T2-TAURUS-1', productName: 'Taurus SC', packQuantity: 78, packUnit: 'fl_oz', state: 'on_bottle' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ needsCooldownConfirm: true, lastPickedUpAt: '2026-12-01T12:00:00Z' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'pulled',
          tag: { id: 't-2', tagCode: 'T2-TAURUS-1', productName: 'Taurus SC', packQuantity: 78, packUnit: 'fl_oz', state: 'pulled' },
        }),
      });

    renderAt('/admin/today/red-tag/T2-TAURUS-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Opened Spare (Reorder 1)' }));
    expect(await screen.findByText(/Order another\?/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Yes, order another' }));
    await waitFor(() => expect(screen.getByText('Red tag pulled. Reorder queued.')).toBeTruthy());
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ confirmCooldown: true });
  });

  test('lists assigned truck red tags and preserves the selected visit query across navigation links', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tags: [
          { id: 't-1', tagCode: 'T2-CROSSCHECK-1', productName: 'LESCO Crosscheck Plus', packQuantity: 1, packUnit: 'gal', packLabel: '1 gal jug', state: 'on_bottle' },
        ],
      }),
    });

    renderAt('/admin/today/red-tags?visit=svc-123');
    expect(await screen.findByText('LESCO Crosscheck Plus')).toBeTruthy();
    expect(screen.getByText('Pull tag')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Today/i }).getAttribute('href')).toBe('/admin/today?visit=svc-123');
    expect(screen.getByRole('link', { name: /LESCO Crosscheck Plus/i }).getAttribute('href')).toBe('/admin/today/red-tag/T2-CROSSCHECK-1?visit=svc-123');
  });

  test('preserves ?visit= on the All tags link from the single tag detail view', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tag: { id: 't-1', tagCode: 'T2-CROSSCHECK-1', productName: 'LESCO Crosscheck Plus', packQuantity: 1, packUnit: 'gal', packLabel: '1 gal jug', state: 'on_bottle' },
      }),
    });

    renderAt('/admin/today/red-tag/T2-CROSSCHECK-1?visit=svc-123');
    expect(await screen.findByText('LESCO Crosscheck Plus')).toBeTruthy();
    expect(screen.getByRole('link', { name: /All tags/i }).getAttribute('href')).toBe('/admin/today/red-tags?visit=svc-123');
  });
});
