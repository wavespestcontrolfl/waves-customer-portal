// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useDispatchAlerts } from '../../hooks/useDispatchAlerts';
import ActionQueuePane from './ActionQueuePane';

vi.mock('../../hooks/useDispatchAlerts', () => ({ useDispatchAlerts: vi.fn() }));
vi.mock('./AlertCard', () => ({ default: () => null }));
afterEach(cleanup);

it('keeps decisions open and clears informational alerts only after confirmation', async () => {
  const clearAlerts = vi.fn(async () => ({ resolved: 1 }));
  useDispatchAlerts.mockReturnValue({
    alerts: [{ id: '1', type: 'visit_not_closed_out' }, { id: '2', type: 'tech_late' }],
    clearAlerts,
  });
  render(<ActionQueuePane />);
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  open();
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('stay open until decided');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(clearAlerts).not.toHaveBeenCalled();
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Clear alerts' }));
  await waitFor(() => expect(clearAlerts).toHaveBeenCalledTimes(1));
  expect(await screen.findByText(/Decision cards stay open/)).toBeVisible();
});
