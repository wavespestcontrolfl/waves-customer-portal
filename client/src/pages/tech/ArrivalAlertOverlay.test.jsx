// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReadOnlyAlertVisitSheet, TodayEnRouteFeedbackToast, VisitArrivalBanner } from './ArrivalAlertOverlay';
import ZeroChemPromptBanner from '../../components/ZeroChemPromptBanner';

vi.mock('../../components/schedule/MobileAppointmentDetailSheet', () => ({ default: () => null }));
beforeEach(() => { vi.stubGlobal('scrollTo', vi.fn()); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const target = { status: 'stale', reasonLabel: 'Unavailable', notice: { id: 'sample', payload: { when: 'Today' } } };
const button = (name) => screen.getByRole('button', { name });

it('keeps the technician retry pair available without Dispatch or acknowledgement', () => {
  const retry = vi.fn();
  const close = vi.fn();
  render(<ReadOnlyAlertVisitSheet target={target} feedError onClose={close} onRetry={retry}
    onOpenDispatch={vi.fn()} onDismissNotice={vi.fn()} />);
  const dialog = screen.getByRole('dialog', { name: 'Arrival alert status' });
  expect(within(dialog).getAllByRole('button')).toHaveLength(2);
  expect(button('Try again')).toHaveClass('ui-btn-primary', 'ui-control-touch');
  expect(button('Back to Today')).toHaveClass('ui-control-touch');
  fireEvent.click(button('Try again'));
  expect(retry).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});

it('shows only Back while loading and keeps the admin actions in one row after loading', () => {
  const order = [];
  const props = { target, isAdminRole: true, onClose: () => order.push('close'),
    onOpenDispatch: () => order.push('dispatch'), onDismissNotice: id => order.push(id) };
  const { rerender } = render(<ReadOnlyAlertVisitSheet {...props} loading />);
  expect(screen.getAllByRole('button')).toEqual([button('Back to Today')]);
  rerender(<ReadOnlyAlertVisitSheet {...props} />);
  expect(button('Got it').parentElement).toHaveClass('u-mobile-slider');
  fireEvent.click(button('Got it'));
  expect(order).toEqual(['sample', 'close']);
  fireEvent.click(button('Open Dispatch'));
  expect(order).toEqual(['sample', 'close', 'close', 'dispatch']);
});

it('keeps the active visit and notice callbacks distinct', () => {
  const open = vi.fn();
  const dismiss = vi.fn();
  const service = { id: 'example-visit' };
  render(<VisitArrivalBanner alert={{ ...target, service }} onOpenActions={open} onDismiss={dismiss} />);
  expect(button('Actions')).toHaveClass('ui-btn-primary', 'ui-control-touch');
  fireEvent.click(button('Actions'));
  expect(open).toHaveBeenCalledWith(service);
  fireEvent.click(button('Got it'));
  expect(dismiss).toHaveBeenCalledWith('sample');
});

it('only offers Dismiss on a visible error', () => {
  const dismiss = vi.fn();
  const error = { message: 'Unavailable', isError: true };
  const { rerender } = render(<TodayEnRouteFeedbackToast enRouteState={error} onDismiss={dismiss} />);
  expect(within(screen.getByRole('alert')).getByRole('button')).toHaveClass('ui-control-touch');
  fireEvent.click(button('Dismiss'));
  expect(dismiss).toHaveBeenCalledOnce();
  rerender(<TodayEnRouteFeedbackToast enRouteState={{ message: 'Updated' }} />);
  expect(screen.getByRole('status')).toHaveTextContent('Updated');
  expect(screen.queryByRole('button')).toBeNull();
  rerender(<TodayEnRouteFeedbackToast enRouteState={error} hidden />);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps the no-product confirmation quiet, explicit and disabled when requested', () => {
  const confirm = vi.fn();
  const { rerender } = render(<ZeroChemPromptBanner open compact disabled onConfirmNoneUsed={confirm} />);
  const bypass = button('None used — complete anyway');
  expect(bypass).toHaveClass('ui-control-touch');
  expect(bypass).not.toHaveClass('ui-btn-primary');
  expect(screen.getByRole('alert')).toHaveTextContent('Add products applied above');
  fireEvent.click(bypass);
  expect(confirm).not.toHaveBeenCalled();
  rerender(<ZeroChemPromptBanner open onConfirmNoneUsed={confirm} />);
  fireEvent.click(button('None used — complete anyway'));
  expect(confirm).toHaveBeenCalledOnce();
  rerender(<ZeroChemPromptBanner open={false} onConfirmNoneUsed={confirm} />);
  expect(screen.queryByRole('alert')).toBeNull();
});
