// @vitest-environment jsdom
// A note typed the moment the sheet appears is kept and saved. React runs a component's effects just after it is on
// screen, so an effect that reset the box wiped what was typed in between.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { createRoot } from 'react-dom/client';
import { configure, fireEvent, getConfig, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MobileAppointmentDetailSheet from './MobileAppointmentDetailSheet';

vi.mock('./MobileCustomerDetailSheet', () => ({ default: () => null }));
vi.mock('./RainOutSheet', () => ({ default: () => null }));
vi.mock('./EstimateProvenanceCard', () => ({ default: () => null }));
vi.mock('../../lib/cardHoldCancel', () => ({ confirmCardHoldFeeChoice: vi.fn() }));
vi.mock('../../hooks/useCustomerCards', () => ({ useCustomerCards: () => ({ cards: null }) }));

window.scrollTo = vi.fn();
const { eventWrapper } = getConfig();
const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
let root;

beforeEach(() => {
  global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  // Render as a browser does: act() would run the effects before the test could type.
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  configure({ eventWrapper: (run) => run() });
});
afterEach(() => {
  root.unmount();
  document.body.innerHTML = '';
  configure({ eventWrapper });
  globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
});

it('keeps and saves a note typed as soon as the box appears', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const onClose = vi.fn();
  const typed = new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      const box = screen.queryByLabelText('Appointment note');
      if (!box) return;
      observer.disconnect();
      fireEvent.change(box, { target: { value: 'Updated gate note' } });
      resolve();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  root = createRoot(host);
  root.render(<MobileAppointmentDetailSheet onClose={onClose} service={{
    id: 'svc-1', status: 'confirmed', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-07-17', customerName: 'Pat Sample', notes: '',
  }} />);
  await typed;
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(screen.getByLabelText('Appointment note')).toHaveValue('Updated gate note');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  const save = fetch.mock.calls.find(([url]) => String(url).includes('/admin/dispatch/svc-1/note'));
  expect(JSON.parse(save[1].body)).toEqual({ notes: 'Updated gate note' });
});
