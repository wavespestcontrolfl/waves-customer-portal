// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import OnboardingCard, { onboardingLink, outstandingLabel } from './OnboardingCard';
import { request } from './common';

vi.mock('./common', async () => ({ ...await vi.importActual('./common'), request: vi.fn() }));
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

const form = { document_id: 'doc-1', title: 'Vehicle agreement', kind: 'form', version_id: 'ver-1', due_at: '2026-10-15T12:00:00Z' };
const policy = { document_id: 'doc-2', title: 'Handbook', kind: 'policy', version_id: 'ver-2', due_at: null };
const card = (props = {}) => render(<MemoryRouter><OnboardingCard available {...props} /></MemoryRouter>);

test('wording is singular for one document and plural for more', () => {
  expect(outstandingLabel(1)).toBe('Sign 1 document to finish setup');
  expect(outstandingLabel(3)).toBe('Sign 3 documents to finish setup');
});

test('the link opens the document under Staff, Team, Documents', () => {
  expect(onboardingLink(form)).toBe('/admin/timetracking?tab=documents&document=doc-1&version=ver-1');
});

test('shows the count and opens the first outstanding document', async () => {
  request.mockResolvedValue({ enabled: true, documents: [form, policy], counts: { outstanding: 2, total: 2 } });
  card();
  expect(await screen.findByText('Sign 2 documents to finish setup')).toBeInTheDocument();
  expect(request).toHaveBeenCalledWith('/onboarding', undefined, expect.anything());
  expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/admin/timetracking?tab=documents&document=doc-1&version=ver-1');
  expect(screen.getByTestId('onboarding-card')).toBeInTheDocument();
});

test('one outstanding document uses the singular wording', async () => {
  request.mockResolvedValue({ enabled: true, documents: [policy], counts: { outstanding: 1, total: 2 } });
  card();
  expect(await screen.findByText('Sign 1 document to finish setup')).toBeInTheDocument();
});

test.each([
  ['nothing is outstanding', { enabled: true, documents: [], counts: { outstanding: 0, total: 1 } }],
  ['the server says onboarding is off', { enabled: false, documents: [form], counts: { outstanding: 1, total: 1 } }],
])('hidden when %s', async (name, payload) => {
  request.mockResolvedValue(payload);
  card();
  await waitFor(() => expect(request).toHaveBeenCalled());
  expect(screen.queryByTestId('onboarding-card')).not.toBeInTheDocument();
});

test('hidden, and nothing is fetched, while staff documents are unavailable', () => {
  card({ available: false });
  expect(request).not.toHaveBeenCalled();
  expect(screen.queryByTestId('onboarding-card')).not.toBeInTheDocument();
});

test('hidden when the read fails, until the signal is back', async () => {
  request.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ enabled: true, documents: [policy] });
  card();
  await act(async () => {});
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('onboarding-card')).not.toBeInTheDocument();
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByTestId('onboarding-card')).toBeInTheDocument();
});
