// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SlotConflictNotice from './SlotConflictNotice';
import RescheduleConfirmModal from './RescheduleConfirmModal';

const mockSlot = vi.hoisted(() => ({
  conflicts: [],
  shiftWarning: null,
  badPairWarning: null,
}));

// The linked-jobs read has its own tests (RescheduleConfirmModal.linked.test.jsx): no linked job here.
vi.mock('./linkedJobs', async (original) => ({ ...await original(), useLinkedJobs: () => ({ together: null }) }));
vi.mock('./useSlotConflicts', () => ({
  useSlotConflicts: () => mockSlot,
}));
vi.mock('./useBestTimes', () => ({
  useBestTimes: () => ({ availability: null }),
}));
vi.mock('./seriesMove', () => ({
  SERIES_ACK_REQUIRED: 'COLLECTIVE_MOVE_ACK_REQUIRED',
  isCollectivePreview: () => false,
  parseSeriesAckError: () => null,
  seriesAckPayload: () => ({}),
  useSeriesMovePreview: () => ({ preview: null, loading: false, replace: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  mockSlot.conflicts = [];
  mockSlot.shiftWarning = null;
  mockSlot.badPairWarning = null;
});

describe('SlotConflictNotice & RescheduleConfirmModal Bad Pair red advisory', () => {
  it('renders red alert card for badPairWarning and hides redundant generic double-booking text', () => {
    render(
      <SlotConflictNotice
        conflicts={[{ customerName: 'Pat Smith', windowStart: '13:00', windowEnd: '14:00' }]}
        badPairWarning={{
          reason: 'shared_hour_cap_exceeded',
          title: '3 customers in 1:00 PM hour (limit is 2)',
          detail: 'Shared arrival hours hold at most 2 nearby stops. Choose another time or save anyway.',
        }}
      />,
    );
    const card = screen.getByTestId('slot-bad-pair-warning');
    expect(card).toHaveAttribute('role', 'alert');
    expect(card).toHaveTextContent('3 customers in 1:00 PM hour (limit is 2)');
    expect(screen.queryByText(/Saving will double-book/)).not.toBeInTheDocument();
  });

  it('shows Choose another time / Save anyway on RescheduleConfirmModal without blocking save', async () => {
    mockSlot.conflicts = [{
      badPair: true,
      reason: 'shared_pair_too_far',
      title: 'Stops are 6.4 miles apart (limit is 4.0 mi)',
      detail: 'Shared-hour stops should stay within 4.0 miles straight-line (~12–15 min drive). Choose another time or save anyway.',
    }];
    const onConfirm = vi.fn(async () => {});
    const onCancel = vi.fn();
    render(
      <RescheduleConfirmModal
        open
        customerName="Jane Doe"
        fromDate="2026-12-20"
        fromMinutes={600}
        toDate="2026-12-21"
        toMinutes={600}
        toWindow="10:00-11:00"
        service={{ id: 'svc-1' }}
        technicianId="tech-1"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByTestId('slot-bad-pair-warning')).toHaveTextContent('Stops are 6.4 miles apart');
    const chooseBtn = screen.getByRole('button', { name: 'Choose another time' });
    const saveBtn = screen.getByRole('button', { name: 'Save anyway' });
    expect(saveBtn).toBeEnabled();
    fireEvent.click(chooseBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.click(saveBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
