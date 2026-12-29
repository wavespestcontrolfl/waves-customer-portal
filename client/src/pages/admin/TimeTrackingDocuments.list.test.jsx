// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import { DocumentsTab } from './staff/DocumentsTab';

// The document list in the new look: one record per document, the expiry in plain words, red once it has passed
// and amber within 30 days. The clock is fixed at Dec 21, 2026, noon ET. Synthetic documents only.
const doc = (id, title, extra) => ({ id, title, category: 'policy', file_type: 'pdf', file_size: 2048, created_at: '2026-09-01T12:00:00Z', ...extra });
const DOCS = [
  doc('d1', 'Lapsed policy', { expiration_date: '2026-12-01' }),
  doc('d2', 'Yesterday policy', { expiration_date: '2026-12-20T00:00:00.000Z' }),
  doc('d3', 'Today policy', { expiration_date: '2026-12-21' }),
  doc('d4', 'Soon policy', { expiration_date: '2027-01-10', technician_name: 'Sample Alpha' }),
  doc('d5', 'Later policy', { expiration_date: '2027-06-30' }),
  doc('d6', 'Open policy', {}),
];

const rowOf = (title) => screen.getByText(title).closest('tr');

describe('Staff document list', () => {
  beforeEach(() => {
    _resetAdminReadCacheForTests();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T17:00:00Z'));
    localStorage.setItem('waves_admin_token', 'synthetic-token');
    vi.stubGlobal('fetch', vi.fn(async (url) => Response.json(String(url).includes('/technicians') ? { technicians: [] } : { documents: DOCS })));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('says when each document expires, red once past and amber within 30 days', async () => {
    render(<DocumentsTab showToast={vi.fn()} />);
    await screen.findByRole('table', { name: 'Documents' });
    const expiry = (title) => rowOf(title).querySelector('[data-label="Expires"]');
    expect(expiry('Lapsed policy')).toHaveTextContent('Expired Dec 1, 2026 (20 days ago)');
    expect(expiry('Lapsed policy')).toHaveClass('text-alert-fg');
    expect(expiry('Yesterday policy')).toHaveTextContent('Expired Dec 20, 2026 (1 day ago)');
    expect(expiry('Today policy')).toHaveTextContent('Dec 21, 2026 (today)');
    expect(expiry('Today policy')).toHaveClass('text-warn-fg');
    expect(expiry('Soon policy')).toHaveTextContent('Jan 10, 2027 (in 20 days)');
    expect(expiry('Soon policy')).toHaveClass('text-warn-fg');
    expect(expiry('Later policy')).toHaveTextContent(/^Jun 30, 2027$/);
    expect(expiry('Later policy')).not.toHaveClass('text-warn-fg');
    expect(expiry('Open policy')).toHaveTextContent(/^—$/);
  });

  it('names who a document is for, its file, and the actions for that row', async () => {
    render(<DocumentsTab showToast={vi.fn()} />);
    await screen.findByRole('table', { name: 'Documents' });
    const soon = within(rowOf('Soon policy'));
    expect(soon.getByText('Sample Alpha')).toBeInTheDocument();
    expect(soon.getByText('PDF · 2 KB')).toBeInTheDocument();
    expect(soon.getByText('Policies')).toBeInTheDocument();
    expect(within(rowOf('Open policy')).getByText('Company-wide')).toBeInTheDocument();
    expect(soon.getByRole('button', { name: 'Download Soon policy' })).toBeInTheDocument();
    expect(soon.getByRole('button', { name: 'Edit Soon policy' })).toBeInTheDocument();
    expect(soon.getByRole('button', { name: 'Archive Soon policy' })).toBeInTheDocument();
  });
});
