// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractCustomerHomeFromStage,
  findDrivewayProgress,
  findEarlierIncompleteStop,
  useBackgroundStagedHolds,
} from './sameDrivewayFlow';
import { BackgroundHoldStrip, DriveOffGuardModal } from '../../components/tech/SameDrivewayParts';
import { DrivewayProgressStrip, StagedSheetBody, UndoSendCountdownBar } from '../../components/tech/FastCompleteSpeedParts';
import * as resumeStore from '../../lib/completion-resume-store';

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('Same-Driveway Tech Flow (PR 1B)', () => {
  const stopA = {
    key: 'driveway:cust-1:prop-1:2026-12-04:360',
    isVisit: true,
    isDrivewayGroup: true,
    primary: { id: 'svc-1', customerName: 'Pat Rivera', serviceType: 'Termite Foam', status: 'on_site' },
    services: [
      { id: 'svc-1', customerName: 'Pat Rivera', serviceType: 'Termite Foam', status: 'on_site' },
      { id: 'svc-2', customerName: 'Pat Rivera', serviceType: 'Bee / Wasp Removal', status: 'on_site' },
    ],
  };
  const stopB = {
    key: 'row:svc-3',
    isVisit: false,
    isDrivewayGroup: false,
    primary: { id: 'svc-3', customerName: 'Jordan Lee', serviceType: 'Quarterly Pest', status: 'confirmed' },
    services: [{ id: 'svc-3', customerName: 'Jordan Lee', serviceType: 'Quarterly Pest', status: 'confirmed' }],
  };

  describe('pure progression, drive-off guard, and Customer-home-only carry-over', () => {
    it('computes Service 1 of 2 -> Next: Bee / Wasp Removal and skips already held siblings', () => {
      const p1 = findDrivewayProgress([stopA, stopB], 'svc-1', {});
      expect(p1.position).toBe(1);
      expect(p1.total).toBe(2);
      expect(p1.nextService.id).toBe('svc-2');
      expect(p1.nextLabel).toBe('Bee / Wasp Removal');

      const p2 = findDrivewayProgress([stopA, stopB], 'svc-2', { 'svc-1': { status: 'pending' } });
      expect(p2.position).toBe(2);
      expect(p2.total).toBe(2);
      expect(p2.nextService).toBeNull();
      expect(p2.nextLabel).toBe('');
      expect(findDrivewayProgress([stopA, stopB], 'svc-3', {})).toBeNull();
    });

    it('fires Drive-Off Guard only for earlier unacknowledged stops with 1 held/completed + 1 open sibling', () => {
      expect(findEarlierIncompleteStop([stopA, stopB], 'svc-3', {})).toBeNull();

      const hitHeld = findEarlierIncompleteStop([stopA, stopB], 'svc-3', { 'svc-1': { status: 'pending' } });
      expect(hitHeld.stop.key).toBe(stopA.key);
      expect(hitHeld.openServices.map((s) => s.id)).toEqual(['svc-2']);

      const stopACompleted1 = { ...stopA, services: [{ ...stopA.services[0], status: 'completed' }, stopA.services[1]] };
      expect(findEarlierIncompleteStop([stopACompleted1, stopB], 'svc-3', {}).openServices.map((s) => s.id)).toEqual(['svc-2']);
      expect(findEarlierIncompleteStop([stopACompleted1, stopB], 'svc-2', {})).toBeNull();
      expect(findEarlierIncompleteStop([stopB, stopACompleted1], 'svc-3', {})).toBeNull();
      expect(findEarlierIncompleteStop([stopACompleted1, stopB], 'svc-3', {}, new Set([stopA.key]))).toBeNull();
    });

    it('scopes persisted holds to operatorId, clears matching IndexedDB attempt on commit, and tracks holds on stage independent of Next', async () => {
      const expired = new Date(Date.now() - 5000).toISOString();
      window.sessionStorage.setItem('waves_tech_bg_holds_v1:op-1', JSON.stringify({
        'svc-1': { serviceId: 'svc-1', serviceName: 'Termite Foam', stageId: 'stg-9', idempotencyKey: 'key-9', sendAfter: expired, status: 'pending', error: '' },
      }));
      const storedBody = { idempotencyKey: 'key-9', note: 'Done' };
      const getSpy = vi.spyOn(resumeStore, 'getFastCompletionAttempt').mockResolvedValue({ available: true, attempt: { body: storedBody } });
      const delSpy = vi.spyOn(resumeStore, 'deleteFastCompletionAttempt').mockResolvedValue(true);
      const request = vi.fn().mockResolvedValue({ staged: { id: 'stg-9', status: 'committed', idempotencyKey: 'key-9' } });
      const onCommitted = vi.fn();

      // Another operator must NOT see op-1's persisted holds
      function HoldHarness({ operatorId }) {
        const { holds } = useBackgroundStagedHolds({ request, onCommitted, stops: [stopA], operatorId });
        return <div data-testid="count">{holds.length}</div>;
      }
      const { rerender } = render(<HoldHarness operatorId="op-2" />);
      expect(screen.getByTestId('count').textContent).toBe('0');
      expect(request).not.toHaveBeenCalled();

      // Signed in as op-1: restores, polls, clears matching IndexedDB attempt, and calls onCommitted
      rerender(<HoldHarness operatorId="op-1" />);
      await waitFor(() => expect(request).toHaveBeenCalledWith('/admin/dispatch/svc-1/stage-complete/status?stageId=stg-9'));
      await waitFor(() => expect(getSpy).toHaveBeenCalledWith('svc-1', 'op-1'));
      await waitFor(() => expect(delSpy).toHaveBeenCalledWith('svc-1', 'op-1', storedBody));
      await waitFor(() => expect(onCommitted).toHaveBeenCalledWith('svc-1'));
      await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('0'));

      // StagedSheetBody notifies driveway.onStaged even if user never taps Next, and clears on cancel even if unmounted
      const onStaged = vi.fn();
      const onUndoCancelled = vi.fn();
      const cancelStaged = vi.fn().mockResolvedValue(true);
      render(
        <StagedSheetBody
          submission={{ staged: { id: 'stg-2', status: 'failed', lastError: 'Timeout' }, cancelStaged, flushStaged: vi.fn() }}
          driveway={{ onStaged, onUndoCancelled }}
        >
          <div />
        </StagedSheetBody>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Back to edit' }));
      await waitFor(() => expect(onUndoCancelled).toHaveBeenCalledTimes(1));

      render(
        <StagedSheetBody
          submission={{ staged: { id: 'stg-3', status: 'pending', sendAfter: new Date(Date.now() + 50000).toISOString() }, cancelStaged: vi.fn(), flushStaged: vi.fn() }}
          driveway={{ onStaged }}
        >
          <div />
        </StagedSheetBody>,
      );
      expect(onStaged).toHaveBeenCalledWith(expect.objectContaining({ id: 'stg-3', status: 'pending' }));
    });

    it('extracts ONLY valid Customer home? answer from staged closeout (never chemicals or notes)', () => {
      expect(extractCustomerHomeFromStage({
        submittedBody: { customerInteraction: 'not_home_full_access', technicianNotes: 'Foamed wall', products: [{ name: 'Termidor' }] },
      })).toBe('not_home_full_access');
      expect(extractCustomerHomeFromStage({ submittedBody: { customerInteraction: 'not_home_partial_access' } })).toBe('not_home_partial_access');
      expect(extractCustomerHomeFromStage({ submittedBody: { customerInteraction: 'bogus' } })).toBeNull();
      expect(extractCustomerHomeFromStage(null)).toBeNull();
    });
  });

  describe('Zero-wait Undo Send handoff, background hold strip, and Drive-Off Guard modal', () => {
    it('shows Next: Bee / Wasp Removal immediately on the 60s Undo countdown and hands off on 1 tap', () => {
      const onOpenNext = vi.fn();
      const staged = { id: 'stg-1', status: 'pending', sendAfter: new Date(Date.now() + 55000).toISOString(), submittedBody: { customerInteraction: 'tech_not_home' } };
      render(
        <>
          <DrivewayProgressStrip driveway={{ position: 1, total: 2, nextLabel: 'Bee / Wasp Removal' }} />
          <UndoSendCountdownBar
            staged={staged}
            onCancel={vi.fn()}
            onFlush={vi.fn()}
            driveway={{ position: 1, total: 2, nextLabel: 'Bee / Wasp Removal', onOpenNext }}
          />
        </>,
      );

      expect(screen.getByText(/Service 1 of 2/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Next: Bee / Wasp Removal →' }));
      expect(onOpenNext).toHaveBeenCalledWith(staged);
    });

    it('renders slim pending Undo pill with direct 1-tap Undo and turns red on background failure without blocking work', () => {
      const onOpenService = vi.fn();
      const onCancelHold = vi.fn();
      const svcRow = { id: 'svc-1', serviceType: 'Termite Foam' };
      const pendingHold = { serviceId: 'svc-1', stageId: 'stg-1', serviceName: 'Termite Foam', status: 'pending', sendAfter: new Date(Date.now() + 40000).toISOString(), serviceRow: svcRow };
      const failedHold = { serviceId: 'svc-2', stageId: 'stg-2', serviceName: 'Bee / Wasp Removal', status: 'failed', error: 'Card check timed out', serviceRow: { id: 'svc-2' } };
      render(
        <BackgroundHoldStrip
          holds={[pendingHold, failedHold]}
          onOpenService={onOpenService}
          onCancelHold={onCancelHold}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /Sending Termite Foam in/i }));
      expect(onOpenService).toHaveBeenCalledWith(svcRow);
      fireEvent.click(screen.getByRole('button', { name: 'Undo Termite Foam' }));
      expect(onCancelHold).toHaveBeenCalledWith(pendingHold);
      expect(screen.getByRole('button', { name: /Bee \/ Wasp Removal not sent — tap to fix/i }).closest('.tf-hold-pill')).toHaveClass('tf-error');
    });

    it('DriveOffGuardModal offers Close now, Not done today — tell office (with optional note), and Head anyway', () => {
      const onCloseService = vi.fn();
      const onNotDoneAlert = vi.fn();
      const onProceedAnyway = vi.fn();
      render(
        <DriveOffGuardModal
          guard={{ stop: stopA, openServices: [stopA.services[1]] }}
          onCloseService={onCloseService}
          onNotDoneAlert={onNotDoneAlert}
          onProceedAnyway={onProceedAnyway}
          onDismiss={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Close Bee / Wasp Removal now' }));
      expect(onCloseService).toHaveBeenCalledWith(stopA.services[1]);

      fireEvent.click(screen.getByRole('button', { name: 'Not done today — tell office' }));
      fireEvent.change(screen.getByLabelText(/Optional note for the office/i), { target: { value: 'Customer asked to hold' } });
      fireEvent.click(screen.getByRole('button', { name: /Confirm — tell office/i }));
      expect(onNotDoneAlert).toHaveBeenCalledWith(stopA.services[1], 'Customer asked to hold');

      fireEvent.click(screen.getByRole('button', { name: 'Head to next stop anyway' }));
      expect(onProceedAnyway).toHaveBeenCalledTimes(1);
    });
  });
});
