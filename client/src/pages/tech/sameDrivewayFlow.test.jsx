// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractCustomerHomeFromStage,
  findDrivewayProgress,
  findEarlierIncompleteStop,
  findUnclosedOnSiteStop,
  useBackgroundStagedHolds,
  useDrivewaySheetBridge,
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

    it('catches earlier single-service on_site stops via findUnclosedOnSiteStop before driving off', () => {
      const singleOpen = {
        key: 'row:svc-single',
        primary: { id: 'svc-single', customerName: 'Alex Ray', serviceType: 'Every 6 Weeks Lawn Care Service', status: 'on_site' },
        services: [{ id: 'svc-single', customerName: 'Alex Ray', serviceType: 'Every 6 Weeks Lawn Care Service', status: 'on_site' }],
      };
      const hit = findUnclosedOnSiteStop([singleOpen, stopB], 'svc-3', {});
      expect(hit?.stop.key).toBe('row:svc-single');
      expect(hit?.openServices.map((s) => s.id)).toEqual(['svc-single']);
      expect(findUnclosedOnSiteStop([singleOpen, stopB], 'svc-3', { 'svc-single': { status: 'pending' } })).toBeNull();
      expect(findUnclosedOnSiteStop([singleOpen, stopB], 'svc-3', {}, new Set(['row:svc-single']))).toBeNull();
    });

    it('the next service at the stop opens on the last answer, until it is taken back', () => {
      let bridge = null;
      const Harness = () => {
        bridge = useDrivewaySheetBridge({ stops: [stopA], operatorId: 'tech-1', request: vi.fn(), rawHandleEnRoute: vi.fn(), openServiceReport: vi.fn(), clearActiveSheets: vi.fn(), fetchSchedule: vi.fn() });
        return null;
      };
      render(<Harness />);
      const next = () => bridge.fieldsFor(stopA.services[1]).initialCustomerHome;
      const { onCustomerHomeChange } = bridge.fieldsFor(stopA.services[0]).driveway;
      onCustomerHomeChange('customer_not_home');
      expect(next()).toBe('customer_not_home');
      onCustomerHomeChange('');
      expect(next()).toBeUndefined();
    });

    it('useDrivewaySheetBridge.handleEnRoute triggers DriveOffGuard for an earlier single-service on_site stop', async () => {
      const singleOpen = {
        key: 'row:svc-single',
        primary: { id: 'svc-single', customerName: 'Alex Ray', serviceType: 'Every 6 Weeks Lawn Care Service', status: 'on_site' },
        services: [{ id: 'svc-single', customerName: 'Alex Ray', serviceType: 'Every 6 Weeks Lawn Care Service', status: 'on_site' }],
      };
      const rawHandleEnRoute = vi.fn();
      let bridgeRef = null;
      function EnRouteHarness() {
        const bridge = useDrivewaySheetBridge({
          stops: [singleOpen, stopB],
          operatorId: 'tech-1',
          request: vi.fn(),
          rawHandleEnRoute,
          openServiceReport: vi.fn(),
          clearActiveSheets: vi.fn(),
          fetchSchedule: vi.fn(),
        });
        bridgeRef = bridge;
        return (
          <button type="button" onClick={() => bridge.handleEnRoute('svc-3')}>
            Go next
          </button>
        );
      }
      render(<EnRouteHarness />);
      fireEvent.click(screen.getByRole('button', { name: 'Go next' }));
      expect(rawHandleEnRoute).not.toHaveBeenCalled();
      expect(bridgeRef.guardProps.guard?.stop?.key).toBe('row:svc-single');
      expect(bridgeRef.guardProps.guard?.openServices?.map((s) => s.id)).toEqual(['svc-single']);
      fireEvent.click(screen.getByRole('button', { name: 'Go next' }));
      expect(rawHandleEnRoute).not.toHaveBeenCalled();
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
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await waitFor(() => expect(onUndoCancelled).toHaveBeenCalledTimes(1));

      render(
        <StagedSheetBody
          submission={{ staged: { id: 'stg-3', status: 'pending', sendAfter: new Date(Date.now() + 50000).toISOString() }, cancelStaged: vi.fn(), flushStaged: vi.fn() }}
          driveway={{ onStaged }}
        >
          <div />
        </StagedSheetBody>,
      );
      expect(onStaged).toHaveBeenCalledWith(expect.objectContaining({ id: 'stg-3', status: 'pending' }), { followupBooking: false });
    });

    it('extracts ONLY valid Customer home? answer from staged closeout (never chemicals or notes)', () => {
      expect(extractCustomerHomeFromStage({
        submittedBody: { customerInteraction: 'not_home_full_access', technicianNotes: 'Foamed wall', products: [{ name: 'Termidor' }] },
      })).toBe('not_home_full_access');
      expect(extractCustomerHomeFromStage({ submittedBody: { customerInteraction: 'not_home_partial_access' } })).toBe('not_home_partial_access');
      expect(extractCustomerHomeFromStage({ submittedBody: { customerInteraction: 'customer_not_home' } })).toBe('customer_not_home');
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

    // The minute's wait ends one of two ways: this screen asks and hears it went, or the schedule already says completed.
    it.each([
      ['the check hears it went', 'on_site', 'committed', true],
      ['the schedule says completed first', 'completed', 'committed', true],
      ['the schedule says completed while the last steps run: not yet, its row waits', 'completed', 'committing', false],
      ['completed some other way', 'completed', 'cancelled', false],
    ])('a held visit that went out is the sent visit: %s', async (_label, status, stage, offered) => {
      window.sessionStorage.setItem('waves_tech_bg_holds_v1:tech-1', JSON.stringify({
        'svc-1': { serviceId: 'svc-1', serviceName: 'Termite Foam', stageId: 'stg-9', idempotencyKey: 'key-9', sendAfter: new Date(Date.now() - 5000).toISOString(), status: 'pending', error: '' },
      }));
      vi.spyOn(resumeStore, 'getFastCompletionAttempt').mockResolvedValue({ available: true, attempt: null });
      const request = vi.fn().mockResolvedValue({ staged: { id: 'stg-9', status: stage, idempotencyKey: 'key-9' } });
      const stops = [{ key: 'row:svc-1', services: [{ id: 'svc-1', customerName: 'Pat Rivera', serviceType: 'Termite Foam', status }] }];
      let bridge = null;
      const steady = { rawHandleEnRoute: vi.fn(), openServiceReport: vi.fn(), clearActiveSheets: vi.fn(), fetchSchedule: vi.fn() };
      function Harness() { bridge = useDrivewaySheetBridge({ stops, operatorId: 'tech-1', request, ...steady }); return null; }
      render(<Harness />);
      await waitFor(() => expect(request).toHaveBeenCalled());
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 30); }); });
      expect(bridge.sentVisit?.customerName ?? null).toBe(offered ? 'Pat Rivera' : null);
    });

    describe('what a visit that went out still needs waits on the strip', () => {
      const owed = { success: true, completionSmsStatus: 'no_phone', invoiceId: 'inv-1', invoiceTotal: 95, invoiceStatus: 'sent' };
      const steady = { rawHandleEnRoute: vi.fn(), openServiceReport: vi.fn(), clearActiveSheets: vi.fn(), fetchSchedule: vi.fn() };
      const run = async ({ result, stage = 'committed', status = 'on_site', mine = true }) => {
        window.sessionStorage.setItem('waves_tech_bg_holds_v1:tech-1', JSON.stringify({
          'svc-1': { serviceId: 'svc-1', serviceName: 'Termite Foam', stageId: 'stg-9', idempotencyKey: 'key-9', sendAfter: new Date(Date.now() - 5000).toISOString(), status: 'pending', error: '', mine },
        }));
        vi.spyOn(resumeStore, 'getFastCompletionAttempt').mockResolvedValue({ available: true, attempt: null });
        const request = vi.fn().mockResolvedValue({ staged: { id: 'stg-9', status: stage, idempotencyKey: 'key-9', result } });
        const stops = [{ key: 'row:svc-1', services: [{ id: 'svc-1', customerName: 'Pat Rivera', serviceType: 'Termite Foam', status }] }];
        const box = {};
        function Harness() {
          box.bridge = useDrivewaySheetBridge({ stops, operatorId: 'tech-1', request, ...steady });
          return <BackgroundHoldStrip holds={box.bridge.holds} request={request} onDone={box.bridge.clearHold} />;
        }
        const view = render(<Harness />);
        await waitFor(() => expect(request).toHaveBeenCalled());
        await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 30); }); });
        return { box, view, Harness };
      };

      it.each([['the send is heard first', 'on_site'], ['the day reads completed first', 'completed']])('an unpaid bill with no pay link stays, opens, and leaves on Done: %s', async (_label, status) => {
        const { box, view, Harness } = await run({ result: owed, status });
        expect(screen.getByRole('button', { name: 'Pat Rivera: payment due' })).toBeInTheDocument();
        // It outlives a reload.
        view.unmount();
        render(<Harness />);
        fireEvent.click(await screen.findByRole('button', { name: 'Open Pat Rivera' }));
        expect(screen.getByRole('button', { name: 'Take payment now ($95.00)' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Done' }));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(box.bridge.holds).toHaveLength(0);
      });

      it.each([
        ['nothing is left to do', { result: { success: true, completionSmsStatus: 'sent' } }],
        ['the pay link went with the report', { result: { ...owed, completionSmsStatus: 'sent', completionSmsType: 'service_complete_with_invoice' } }],
        ['someone else finished it', { result: owed, mine: false }],
      ])('leaves no row when %s', async (_label, given) => {
        const { box } = await run(given);
        expect(box.bridge.holds).toHaveLength(0);
      });

      it('a payment due survives a lost answer after the day reads completed', async () => {
        window.sessionStorage.setItem('waves_tech_bg_holds_v1:tech-1', JSON.stringify({
          'svc-1': { serviceId: 'svc-1', serviceName: 'Termite Foam', stageId: 'stg-9', idempotencyKey: 'key-9', sendAfter: new Date(Date.now() + 40000).toISOString(), status: 'pending', error: '', mine: true },
        }));
        vi.spyOn(resumeStore, 'getFastCompletionAttempt').mockResolvedValue({ available: true, attempt: null });
        const request = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'))
          .mockResolvedValue({ staged: { id: 'stg-9', status: 'committed', idempotencyKey: 'key-9', result: owed } });
        const stops = [{ key: 'row:svc-1', services: [{ id: 'svc-1', customerName: 'Pat Rivera', serviceType: 'Termite Foam', status: 'completed' }] }];
        function Harness() {
          const bridge = useDrivewaySheetBridge({ stops, operatorId: 'tech-1', request, ...steady });
          return <BackgroundHoldStrip holds={bridge.holds} request={request} onDone={bridge.clearHold} />;
        }
        render(<Harness />);
        expect(await screen.findByRole('button', { name: 'Pat Rivera: payment due' }, { timeout: 4000 })).toBeInTheDocument();
        expect(request).toHaveBeenCalledTimes(2);
      });

      it('a closeout still finishing is asked about on the timer, not on every render of the day', async () => {
        window.sessionStorage.setItem('waves_tech_bg_holds_v1:tech-1', JSON.stringify({
          'svc-1': { serviceId: 'svc-1', serviceName: 'Termite Foam', stageId: 'stg-9', idempotencyKey: 'key-9', sendAfter: new Date(Date.now() - 5000).toISOString(), status: 'pending', error: '', mine: true },
        }));
        const request = vi.fn().mockResolvedValue({ staged: { id: 'stg-9', status: 'committing', idempotencyKey: 'key-9' } });
        function Harness() { // Today groups its stops again on every render
          const stops = [{ key: 'row:svc-1', services: [{ id: 'svc-1', customerName: 'Pat Rivera', serviceType: 'Termite Foam', status: 'completed' }] }];
          const bridge = useDrivewaySheetBridge({ stops, operatorId: 'tech-1', request, ...steady });
          return <BackgroundHoldStrip holds={bridge.holds} request={request} />;
        }
        render(<Harness />);
        await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 500); }); });
        expect(request.mock.calls.length).toBeLessThanOrEqual(2);
      });

      it('a closeout still finishing its last steps is kept until its answer is known', async () => {
        const { box } = await run({ stage: 'committing', status: 'completed' });
        expect(box.bridge.holds.map((h) => h.status)).toEqual(['committing']);
      });
    });

    it('background Undo persists server submittedBody into IndexedDB BEFORE cancelling (cross-device safe) and aborts cancel if storage write fails', async () => {
      const submittedBody = {
        visitOutcome: 'completed',
        technicianNotes: 'Treated kitchen and garage perimeter for ants.',
        products: [{ productId: 'p1', totalAmount: 1.6 }],
      };
      const calls = [];
      const request = vi.fn(async (url) => {
        calls.push(url);
        if (url.includes('/stage-complete/status')) return { staged: { id: 'stg-x', status: 'pending', submittedBody } };
        if (url.includes('/stage-complete/cancel')) return { cancelled: true, staged: { id: 'stg-x', status: 'cancelled', submittedBody } };
        return {};
      });
      const getSpy = vi.spyOn(resumeStore, 'getFastCompletionAttempt').mockResolvedValue({ available: true, attempt: null });
      const putSpy = vi.spyOn(resumeStore, 'putFastCompletionAttempt').mockResolvedValue(true);
      const openServiceReport = vi.fn();
      const fetchSchedule = vi.fn();

      const stopWithHold = {
        key: 'row:svc-x',
        isVisit: false,
        services: [{
          id: 'svc-x',
          serviceType: 'Quarterly Pest Control',
          status: 'on_site',
          activeStagedHold: { id: 'stg-x', status: 'pending', serviceLine: 'pest', sendAfter: new Date(Date.now() + 45000).toISOString() },
        }],
      };

      let bridgeRef = null;
      function Harness() {
        const bridge = useDrivewaySheetBridge({
          stops: [stopWithHold],
          operatorId: 'tech-1',
          request,
          rawHandleEnRoute: vi.fn(),
          openServiceReport,
          clearActiveSheets: vi.fn(),
          fetchSchedule,
        });
        bridgeRef = bridge;
        return <div>{bridge.holds.length}</div>;
      }

      render(<Harness />);
      await waitFor(() => expect(bridgeRef.holds).toHaveLength(1));

      const ok = await bridgeRef.cancelHold(bridgeRef.holds[0]);
      expect(ok).toBe(true);
      expect(getSpy).toHaveBeenCalledWith('svc-x', 'tech-1');
      // Call 0 writes stage-keyed copy before /cancel; call 1 rotates to a fresh idempotencyKey via atomic CAS after /cancel succeeds.
      expect(putSpy).toHaveBeenCalledTimes(2);
      expect(putSpy.mock.calls[0][2].body.technicianNotes).toBe('Treated kitchen and garage perimeter for ants.');
      expect(putSpy.mock.calls[1][2].allowKeyRotation).toBe(true);
      expect(calls[0]).toContain('/stage-complete/status');
      expect(calls[1]).toContain('/stage-complete/cancel');
      expect(openServiceReport).toHaveBeenCalledWith(expect.objectContaining({
        id: 'svc-x',
        restoredFromUndo: expect.objectContaining({ technicianNotes: 'Treated kitchen and garage perimeter for ants.' }),
      }));

      // If IndexedDB cannot persist the server draft, abort cancel so the only copy is NOT deleted on the server.
      calls.length = 0;
      putSpy.mockResolvedValueOnce(false);
      const okFail = await bridgeRef.cancelHold({
        serviceId: 'svc-x', stageId: 'stg-x', serviceName: 'Quarterly Pest Control', serviceRow: { id: 'svc-x' },
      });
      expect(okFail).toBe(false);
      expect(calls.some((u) => u.includes('/stage-complete/cancel'))).toBe(false);

      // P0 #2: If local IndexedDB holds a DIFFERENT submission (mismatched idempotencyKey), abort cancel so neither draft is lost.
      calls.length = 0;
      getSpy.mockResolvedValueOnce({ available: true, attempt: { body: { idempotencyKey: 'local-different-key', technicianNotes: 'Local draft' } } });
      const okConflict = await bridgeRef.cancelHold({
        serviceId: 'svc-x', stageId: 'stg-x', idempotencyKey: 'remote-hold-key', serviceName: 'Quarterly Pest Control', serviceRow: { id: 'svc-x' },
      });
      expect(okConflict).toBe(false);
      expect(calls.some((u) => u.includes('/stage-complete/cancel'))).toBe(false);
    });
  });
});
