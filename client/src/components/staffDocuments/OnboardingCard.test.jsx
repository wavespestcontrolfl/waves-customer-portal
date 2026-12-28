// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { onboardingLink, useOutstandingDocuments } from './OnboardingCard';
import { request } from './common';

vi.mock('./common', async () => ({ ...await vi.importActual('./common'), request: vi.fn() }));
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

const form = { document_id: 'doc-1', title: 'Vehicle agreement', kind: 'form', version_id: 'ver-1', due_at: '2026-10-15T12:00:00Z' };
const policy = { document_id: 'doc-2', title: 'Handbook', kind: 'policy', version_id: 'ver-2', due_at: null };
function Titles({ available = true }) {
  const documents = useOutstandingDocuments(available);
  return documents.length ? <p data-testid="outstanding">{documents.map((d) => d.title).join(', ')}</p> : null;
}
const card = (props = {}) => render(<Titles {...props} />);

test('the link opens the document under Staff, Team, Documents', () => {
  expect(onboardingLink(form)).toBe('/admin/timetracking?tab=documents&document=doc-1&version=ver-1');
});

test('lists what is left to sign', async () => {
  request.mockResolvedValue({ enabled: true, documents: [form, policy] });
  card();
  expect(await screen.findByText('Vehicle agreement, Handbook')).toBeInTheDocument();
  expect(request).toHaveBeenCalledWith('/onboarding', undefined, expect.anything());
});

test.each([
  ['nothing is outstanding', { enabled: true, documents: [], counts: { outstanding: 0, total: 1 } }],
  ['the server says onboarding is off', { enabled: false, documents: [form], counts: { outstanding: 1, total: 1 } }],
])('hidden when %s', async (name, payload) => {
  request.mockResolvedValue(payload);
  card();
  await waitFor(() => expect(request).toHaveBeenCalled());
  expect(screen.queryByTestId('outstanding')).not.toBeInTheDocument();
});

test('hidden, and nothing is fetched, while staff documents are unavailable', () => {
  card({ available: false });
  expect(request).not.toHaveBeenCalled();
  expect(screen.queryByTestId('outstanding')).not.toBeInTheDocument();
});

test('hidden when the read fails, until the signal is back', async () => {
  request.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ enabled: true, documents: [policy] });
  card();
  await act(async () => {});
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('outstanding')).not.toBeInTheDocument();
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByTestId('outstanding')).toBeInTheDocument();
});
