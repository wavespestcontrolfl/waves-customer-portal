// @vitest-environment jsdom
// client/src/hooks/useUndoSendStage.test.jsx
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useUndoSendStage, { computeSecondsLeft } from './useUndoSendStage';
import useFastCompleteSubmit from './useFastCompleteSubmit';
import { putFastCompletionAttempt } from '../lib/completion-resume-store';

const attemptStore = vi.hoisted(() => new Map());

vi.mock('../lib/completion-resume-store', () => ({
  getFastCompletionAttempt: vi.fn(async (serviceId, operatorId) => {
    const attempt = attemptStore.get(`${operatorId}:${serviceId}`) || null;
    return { available: true, attempt };
  }),
  putFastCompletionAttempt: vi.fn(async (serviceId, operatorId, doc) => {
    attemptStore.set(`${operatorId}:${serviceId}`, doc);
    return true;
  }),
  deleteFastCompletionAttempt: vi.fn(async (serviceId, operatorId, expectedBody) => {
    const key = `${operatorId}:${serviceId}`;
    const cur = attemptStore.get(key);
    if (!cur || JSON.stringify(cur.body) === JSON.stringify(expectedBody)) {
      attemptStore.delete(key);
    }
    return true;
  }),
  hasFastCompletionMarker: vi.fn(() => false),
}));

describe('computeSecondsLeft', () => {
  test('clamps countdown cleanly between 0 and 120 seconds', () => {
    const now = Date.parse('2026-12-02T10:00:00.000Z');
    expect(computeSecondsLeft('2026-12-02T10:00:45.000Z', now)).toBe(45);
    expect(computeSecondsLeft('2026-12-02T09:59:50.000Z', now)).toBe(0);
    expect(computeSecondsLeft(null, now)).toBe(0);
  });
});

describe('useUndoSendStage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('binds cancel and flush requests to stageId and returns flush result', async () => {
    const request = vi.fn(async (url) => {
      if (url.endsWith('/stage-complete')) {
        return {
          ok: true,
          staged: {
            id: 'stg-1',
            status: 'pending',
            sendAfter: '2026-12-02T10:01:00.000Z',
          },
        };
      }
      if (url.endsWith('/stage-complete/cancel')) {
        return { ok: true, cancelled: true, staged: { id: 'stg-1', status: 'cancelled' } };
      }
      if (url.endsWith('/stage-complete/flush')) {
        return { success: true, serviceRecordId: 'rec-99', invoiceId: 'inv-5', customerText: 'Sent!' };
      }
      return { ok: true, staged: null };
    });

    const onCommitted = vi.fn();
    const onCancelled = vi.fn();
    const { result } = renderHook(() => useUndoSendStage({
      base: '/admin/dispatch/svc-1',
      request,
      serviceId: 'svc-1',
      undoSend: { enabled: true, holdSeconds: 60, directAllowed: true, serviceLine: 'pest', pending: null },
      serviceLine: 'pest',
      onCommitted,
      onCancelled,
    }));

    await act(async () => {
      await result.current.stageSubmit({ body: { technicianNotes: 'Treated' }, summary: 'Done' });
    });
    expect(result.current.staged?.id).toBe('stg-1');

    await act(async () => {
      await result.current.cancelStaged();
    });
    expect(result.current.staged).toBeNull();
    expect(request).toHaveBeenCalledWith(
      '/admin/dispatch/svc-1/stage-complete/cancel',
      { method: 'POST', body: JSON.stringify({ stageId: 'stg-1' }) },
    );
    expect(onCancelled).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.stageSubmit({ body: { technicianNotes: 'Updated' }, summary: 'Done v2' });
    });
    await act(async () => {
      await result.current.flushStaged();
    });
    expect(request).toHaveBeenCalledWith(
      '/admin/dispatch/svc-1/stage-complete/flush',
      { method: 'POST', body: JSON.stringify({ stageId: 'stg-1' }) },
    );
    expect(onCommitted).toHaveBeenCalledWith(expect.objectContaining({
      summary: 'Done v2',
      customerText: 'Sent!',
      response: expect.objectContaining({ serviceRecordId: 'rec-99', invoiceId: 'inv-5' }),
    }));
  });

  test('polls at a steady 2s interval and preserves full completion result on automatic commit', async () => {
    let polls = 0;
    const request = vi.fn(async (url) => {
      if (url.includes('/stage-complete/status')) {
        polls += 1;
        if (polls === 1) {
          return { ok: true, staged: { id: 'stg-2', status: 'committing', sendAfter: '2026-12-02T10:00:05.000Z' } };
        }
        return {
          ok: true,
          staged: {
            id: 'stg-2',
            status: 'committed',
            serviceRecordId: 'rec-22',
            result: { success: true, serviceRecordId: 'rec-22', invoiceId: 'inv-22', customerText: 'Delivered' },
          },
        };
      }
      return {};
    });
    const onCommitted = vi.fn();

    renderHook(() => useUndoSendStage({
      base: '/admin/dispatch/svc-2',
      request,
      serviceId: 'svc-2',
      undoSend: {
        enabled: true,
        holdSeconds: 60,
        directAllowed: true,
        pending: { id: 'stg-2', status: 'pending', sendAfter: '2026-12-02T10:00:05.000Z' },
      },
      onCommitted,
    }));

    // Countdown ends at 5.25s -> 1st poll returns committing
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5300);
    });
    expect(polls).toBe(1);
    expect(request).toHaveBeenCalledWith('/admin/dispatch/svc-2/stage-complete/status?stageId=stg-2');
    // Interval is strictly 2000ms, NOT 250ms
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(polls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(polls).toBe(2);
    expect(onCommitted).toHaveBeenCalledWith(expect.objectContaining({
      customerText: 'Delivered',
      response: expect.objectContaining({ serviceRecordId: 'rec-22', invoiceId: 'inv-22' }),
    }));
  });

  test('hands off confirmable 409 prompts back to confirmation flow', async () => {
    const request = vi.fn(async (url) => {
      if (url.includes('/stage-complete/status')) {
        return {
          ok: true,
          staged: {
            id: 'stg-3',
            status: 'failed',
            resultStatus: 409,
            result: { code: 'report_rules_review', message: 'Check report wording' },
            submittedBody: { idempotencyKey: 'k3', technicianNotes: 'Edited report' },
          },
        };
      }
      if (url.endsWith('/stage-complete/cancel')) return { ok: true, cancelled: true };
      return {};
    });
    const onConfirmPrompt = vi.fn();

    renderHook(() => useUndoSendStage({
      base: '/admin/dispatch/svc-3',
      request,
      serviceId: 'svc-3',
      confirmable: true,
      undoSend: {
        enabled: true,
        holdSeconds: 60,
        directAllowed: true,
        pending: { id: 'stg-3', status: 'committing', sendAfter: '2026-12-02T10:00:00.000Z' },
      },
      onConfirmPrompt,
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(onConfirmPrompt).toHaveBeenCalledWith({
      code: 'report_rules_review',
      message: 'Check report wording',
      body: { idempotencyKey: 'k3', technicianNotes: 'Edited report' },
      summary: '',
      reopened: true,
    });
    expect(request).toHaveBeenCalledWith(
      '/admin/dispatch/svc-3/stage-complete/cancel',
      { method: 'POST', body: JSON.stringify({ stageId: 'stg-3' }) },
    );
  });

  test('discards late status responses after switching visits', async () => {
    let resolveLatePoll;
    const request = vi.fn(() => new Promise((resolve) => { resolveLatePoll = resolve; }));
    const onCommitted = vi.fn();

    const { rerender } = renderHook(
      ({ serviceId }) => useUndoSendStage({
        base: `/admin/dispatch/${serviceId}`,
        request,
        serviceId,
        operatorId: 'op-1',
        undoSend: {
          enabled: true,
          holdSeconds: 60,
          pending: { id: `stg-${serviceId}`, status: 'committing', sendAfter: '2026-12-02T10:00:00.000Z' },
        },
        onCommitted,
      }),
      { initialProps: { serviceId: 'svc-a' } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(request).toHaveBeenCalledWith('/admin/dispatch/svc-a/stage-complete/status?stageId=stg-svc-a');

    rerender({ serviceId: 'svc-b' });
    await act(async () => {
      resolveLatePoll({ ok: true, staged: { id: 'stg-svc-a', scheduledServiceId: 'svc-a', status: 'committed' } });
    });
    expect(onCommitted).not.toHaveBeenCalled();
  });

  test('fires onFailed for polled structured failures and finishes immediately on committed replay', async () => {
    const request = vi.fn(async (url) => {
      if (url.includes('/stage-complete/status')) {
        return {
          ok: true,
          staged: {
            id: 'stg-f1',
            status: 'failed',
            resultStatus: 409,
            result: { code: 'property_service_area_changed', error: 'Area changed' },
          },
        };
      }
      if (url.endsWith('/stage-complete')) {
        return {
          ok: true,
          replayed: true,
          staged: {
            id: 'stg-c1',
            status: 'committed',
            result: { success: true, serviceRecordId: 'rec-c1', invoiceId: 'inv-c1' },
          },
        };
      }
      return {};
    });
    const onFailed = vi.fn();
    const onCommitted = vi.fn();
    const { result } = renderHook(() => useUndoSendStage({
      base: '/admin/dispatch/svc-f1',
      request,
      serviceId: 'svc-f1',
      undoSend: {
        enabled: true,
        holdSeconds: 60,
        pending: { id: 'stg-f1', status: 'committing', sendAfter: '2026-12-02T10:00:00.000Z' },
      },
      onFailed,
      onCommitted,
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ code: 'property_service_area_changed' }));

    await act(async () => {
      await result.current.stageSubmit({ body: { technicianNotes: 'Retry' }, summary: 'Done' });
    });
    expect(onCommitted).toHaveBeenCalledWith(expect.objectContaining({
      response: expect.objectContaining({ serviceRecordId: 'rec-c1', invoiceId: 'inv-c1' }),
    }));
  });

  test('ignores late flush and cancel mutation responses after switching visits', async () => {
    let resolveFlush;
    const request = vi.fn((url) => {
      if (url.endsWith('/stage-complete/flush')) {
        return new Promise((resolve) => { resolveFlush = resolve; });
      }
      return Promise.resolve({ ok: true, staged: null });
    });
    const onCommitted = vi.fn();

    const { result, rerender } = renderHook(
      ({ serviceId }) => useUndoSendStage({
        base: `/admin/dispatch/${serviceId}`,
        request,
        serviceId,
        operatorId: 'op-1',
        undoSend: {
          enabled: true,
          holdSeconds: 60,
          pending: { id: `stg-${serviceId}`, status: 'pending', sendAfter: '2026-12-02T10:01:00.000Z' },
        },
        onCommitted,
      }),
      { initialProps: { serviceId: 'svc-1' } },
    );

    let flushPromise;
    await act(async () => {
      flushPromise = result.current.flushStaged();
    });

    rerender({ serviceId: 'svc-2' });
    await act(async () => {
      resolveFlush({ success: true, serviceRecordId: 'rec-1', invoiceId: 'inv-1' });
      await flushPromise;
    });
    expect(onCommitted).not.toHaveBeenCalled();
    expect(result.current.stageBusy).toBe(false);
    expect(result.current.staged?.id).toBe('stg-svc-2');
  });

  test('fires remote cancellation with reopened:false for in-session submits and reopened:true for hydrated holds', async () => {
    const request = vi.fn(async (url) => {
      if (url.endsWith('/stage-complete')) {
        return { ok: true, staged: { id: 'stg-in-session', status: 'pending', sendAfter: '2026-12-02T10:00:05.000Z' } };
      }
      if (url.includes('/stage-complete/status')) {
        return { ok: true, staged: { id: url.includes('stg-in-session') ? 'stg-in-session' : 'stg-remote', status: 'cancelled' } };
      }
      return {};
    });
    const onHydratedCancelled = vi.fn();
    renderHook(() => useUndoSendStage({
      base: '/admin/dispatch/svc-remote',
      request,
      serviceId: 'svc-remote',
      undoSend: {
        enabled: true,
        holdSeconds: 60,
        pending: { id: 'stg-remote', status: 'pending', sendAfter: '2026-12-02T10:00:05.000Z' },
      },
      onCancelled: onHydratedCancelled,
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5300);
    });
    expect(onHydratedCancelled).toHaveBeenCalledWith(expect.objectContaining({
      reopened: true,
      remoteCancelled: true,
    }));

    const onInSessionCancelled = vi.fn();
    const { result } = renderHook(() => useUndoSendStage({
      base: '/admin/dispatch/svc-session',
      request,
      serviceId: 'svc-session',
      undoSend: { enabled: true, holdSeconds: 60 },
      onCancelled: onInSessionCancelled,
    }));
    await act(async () => {
      await result.current.stageSubmit({ body: { idempotencyKey: 'k-s1', technicianNotes: 'In form' }, summary: 'Visit' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5300);
    });
    expect(onInSessionCancelled).toHaveBeenCalledWith(expect.objectContaining({
      reopened: false,
      remoteCancelled: true,
    }));
  });

  test('blocks Retry while stageLoading is true and hydrates/polls countdown on 409 completion_already_staged with details', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));
    try {
      const attemptBody = { idempotencyKey: 'k-race', technicianNotes: 'Saved offline' };
      attemptStore.set('op-race:svc-race', { body: attemptBody, summary: 'Race visit' });
      const stagedRow = { id: 'stg-live', status: 'pending', sendAfter: '2026-12-02T10:00:05.000Z' };
      const request = vi.fn(async (url) => {
        if (url.endsWith('/complete')) {
          throw Object.assign(new Error('Held on server'), {
            status: 409,
            code: 'completion_already_staged',
            details: { code: 'completion_already_staged', staged: stagedRow },
          });
        }
        if (url.includes('/stage-complete/status')) {
          return {
            ok: true,
            staged: {
              id: 'stg-live',
              status: 'committed',
              serviceRecordId: 'rec-live',
              result: { success: true, serviceRecordId: 'rec-live', invoiceId: 'inv-live' },
            },
          };
        }
        return {};
      });

      const { result, rerender } = renderHook(
        ({ stageLoading }) => useFastCompleteSubmit({
          base: '/admin/dispatch/svc-race',
          request,
          serviceId: 'svc-race',
          operatorId: 'op-race',
          stageLoading,
        }),
        { initialProps: { stageLoading: true } },
      );

      await act(async () => {});
      expect(result.current.stageLoading).toBe(true);
      await act(async () => {
        await result.current.retry();
      });
      expect(request).not.toHaveBeenCalled();

      rerender({ stageLoading: false });
      await act(async () => {
        await result.current.retry();
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(result.current.staged?.id).toBe('stg-live');
      expect(result.current.restored).toBe(false);

      // Even with undoSend=null (recovery-only), active hydrated stage still polls to commit!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5300);
      });
      expect(request).toHaveBeenCalledWith('/admin/dispatch/svc-race/stage-complete/status?stageId=stg-live');
      expect(result.current.done?.response).toEqual(expect.objectContaining({
        serviceRecordId: 'rec-live',
        invoiceId: 'inv-live',
      }));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useFastCompleteSubmit staged reopen draft preservation', () => {
  beforeEach(() => {
    attemptStore.clear();
  });

  test('keeps attempt across staging, restores submittedBody before cancelling on reopen, and clears on commit', async () => {
    const callOrder = [];
    const stagedPayload = {
      idempotencyKey: 'k-reopen',
      technicianNotes: 'Custom treatment note',
      chemicals: [{ productId: 'chem-1', amount: '2 oz' }],
      photos: [{ key: 'p1.jpg' }],
    };
    const request = vi.fn(async (url) => {
      if (url.endsWith('/stage-complete')) {
        callOrder.push('stage');
        return {
          ok: true,
          staged: {
            id: 'stg-r1',
            status: 'pending',
            sendAfter: '2026-12-02T10:01:00.000Z',
            submittedBody: stagedPayload,
          },
        };
      }
      if (url.endsWith('/stage-complete/cancel')) {
        callOrder.push('cancel');
        // Exact draft must already be persisted locally before server cancel fires.
        expect(attemptStore.get('op-1:svc-reopen')?.body).toEqual(stagedPayload);
        return { ok: true, cancelled: true, staged: { id: 'stg-r1', status: 'cancelled', submittedBody: stagedPayload } };
      }
      return {};
    });

    // Simulate reopening on a fresh instance (or cleared IDB) where server holds submittedBody
    const { result } = renderHook(() => useFastCompleteSubmit({
      base: '/admin/dispatch/svc-reopen',
      request,
      serviceId: 'svc-reopen',
      operatorId: 'op-1',
      undoSend: {
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        pending: {
          id: 'stg-r1',
          status: 'pending',
          idempotencyKey: 'k-reopen',
          sendAfter: '2026-12-02T10:01:00.000Z',
          submittedBody: stagedPayload,
        },
      },
    }));

    await act(async () => {});
    expect(result.current.staged?.id).toBe('stg-r1');
    expect(result.current.restored).toBe(false);

    await act(async () => {
      await result.current.cancelStaged();
    });
    expect(callOrder).toEqual(['cancel']);
    expect(result.current.staged).toBeNull();
    expect(result.current.restored).toBe(true);
    expect(result.current.retryPending).toBe(true);
    expect(result.current.hasPendingBody()).toBe(true);
    const savedBody = attemptStore.get('op-1:svc-reopen')?.body;
    expect(savedBody).toEqual({
      ...stagedPayload,
      idempotencyKey: expect.any(String),
    });
    expect(savedBody.idempotencyKey).not.toBe('k-reopen');
  });

  test('preserves a competing device draft when 409 completion_already_staged belongs to another submission key', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));
    try {
      const localDraft = { idempotencyKey: 'k-loser', technicianNotes: 'My unsent notes', photos: [{ key: 'my.jpg' }] };
      attemptStore.set('op-loser:svc-conflict', { body: localDraft, summary: 'Loser visit' });
      const winningStage = {
        id: 'stg-winner',
        status: 'pending',
        idempotencyKey: 'k-winner',
        sendAfter: '2026-12-02T10:00:05.000Z',
      };
      const request = vi.fn(async (url) => {
        if (url.endsWith('/complete')) {
          throw Object.assign(new Error('Already staged'), {
            status: 409,
            code: 'completion_already_staged',
            details: { code: 'completion_already_staged', staged: winningStage },
          });
        }
        if (url.includes('/stage-complete/status')) {
          return {
            ok: true,
            staged: {
              id: 'stg-winner',
              status: 'cancelled',
              idempotencyKey: 'k-winner',
            },
          };
        }
        return {};
      });

      const { result } = renderHook(() => useFastCompleteSubmit({
        base: '/admin/dispatch/svc-conflict',
        request,
        serviceId: 'svc-conflict',
        operatorId: 'op-loser',
        stageLoading: false,
      }));

      await act(async () => {});
      await act(async () => {
        await result.current.retry();
      });
      expect(result.current.staged?.id).toBe('stg-winner');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5300);
      });
      expect(result.current.staged).toBeNull();
      expect(result.current.restored).toBe(true);
      expect(result.current.hasPendingBody()).toBe(true);
      expect(attemptStore.get('op-loser:svc-conflict')?.body).toEqual(localDraft);
    } finally {
      vi.useRealTimers();
    }
  });

  test('restores and persists submittedBody when a reloaded hold is cancelled remotely during status polling', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));
    try {
      const stagedPayload = {
        idempotencyKey: 'k-remote',
        technicianNotes: 'Reloaded draft notes',
        chemicals: [{ productId: 'chem-2', amount: '4 oz' }],
        photos: [{ key: 'reload.jpg' }],
      };
      attemptStore.set('op-1:svc-remote-cancel', { body: stagedPayload, summary: 'Remote cancel visit' });
      const request = vi.fn(async (url) => {
        if (url.includes('/stage-complete/status')) {
          return { ok: true, staged: { id: 'stg-remote', status: 'cancelled', idempotencyKey: 'k-remote' } };
        }
        return {};
      });

      const { result } = renderHook(() => useFastCompleteSubmit({
        base: '/admin/dispatch/svc-remote-cancel',
        request,
        serviceId: 'svc-remote-cancel',
        operatorId: 'op-1',
        undoSend: {
          enabled: true,
          acceptNew: true,
          holdSeconds: 60,
          pending: {
            id: 'stg-remote',
            status: 'pending',
            idempotencyKey: 'k-remote',
            sendAfter: '2026-12-02T10:00:05.000Z',
            submittedBody: stagedPayload,
          },
        },
      }));

      await act(async () => {});
      expect(result.current.staged?.id).toBe('stg-remote');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5300);
      });
      expect(result.current.staged).toBeNull();
      expect(result.current.restored).toBe(true);
      expect(result.current.retryPending).toBe(true);
      const saved = attemptStore.get('op-1:svc-remote-cancel')?.body;
      expect(saved).toEqual({
        ...stagedPayload,
        idempotencyKey: expect.any(String),
      });
      expect(saved.idempotencyKey).not.toBe('k-remote');
    } finally {
      vi.useRealTimers();
    }
  });

  test('activates restored confirmation view when a hydrated report-flow hold without local IDB fails with report_rules_review', async () => {
    const request = vi.fn(async () => ({ ok: true }));
    const { result } = renderHook(() => useFastCompleteSubmit({
      base: '/admin/dispatch/svc-confirm',
      request,
      serviceId: 'svc-confirm',
      operatorId: 'op-1',
      confirmable: true,
      undoSend: {
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        pending: {
          id: 'stg-confirm',
          status: 'failed',
          idempotencyKey: 'k-confirm-old',
          resultStatus: 409,
          result: { code: 'report_rules_review', error: 'Review report wording' },
          submittedBody: { idempotencyKey: 'k-confirm-old', technicianNotes: 'Report notes' },
        },
      },
    }));

    await act(async () => {});
    expect(result.current.prompt).toEqual({ code: 'report_rules_review', message: 'Review report wording' });
    expect(result.current.restored).toBe(true);
    expect(result.current.hasPendingBody()).toBe(true);
  });

  test('preserves distinct local saved draft when undoing a context-hydrated hold from another device', async () => {
    const localDraftB = { idempotencyKey: 'k-local-b', technicianNotes: 'Local draft B', photos: [{ key: 'b.jpg' }] };
    attemptStore.set('op-hy:svc-hy-undo', { body: localDraftB, summary: 'Local B' });
    const remoteHoldA = {
      id: 'stg-remote-a',
      status: 'pending',
      idempotencyKey: 'k-remote-a',
      sendAfter: '2026-12-02T10:01:00.000Z',
      submittedBody: { idempotencyKey: 'k-remote-a', technicianNotes: 'Remote hold A' },
    };
    const request = vi.fn(async (url) => {
      if (url.endsWith('/stage-complete/cancel')) {
        return { ok: true, cancelled: true, staged: { ...remoteHoldA, status: 'cancelled' } };
      }
      return {};
    });

    const { result } = renderHook(() => useFastCompleteSubmit({
      base: '/admin/dispatch/svc-hy-undo',
      request,
      serviceId: 'svc-hy-undo',
      operatorId: 'op-hy',
      undoSend: {
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        pending: remoteHoldA,
      },
    }));

    await act(async () => {});
    expect(result.current.staged?.id).toBe('stg-remote-a');

    await act(async () => {
      await result.current.cancelStaged();
    });
    expect(request).toHaveBeenCalledWith(
      '/admin/dispatch/svc-hy-undo/stage-complete/cancel',
      { method: 'POST', body: JSON.stringify({ stageId: 'stg-remote-a' }) },
    );
    expect(attemptStore.get('op-hy:svc-hy-undo')?.body).toEqual(localDraftB);
    expect(result.current.restored).toBe(true);
    expect(result.current.retryPending).toBe(true);
    expect(result.current.hasPendingBody()).toBe(true);
  });

  test('preserves distinct local saved draft when a context-hydrated hold from another device commits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));
    try {
      const localDraftB = { idempotencyKey: 'k-local-b', technicianNotes: 'Local draft B', photos: [{ key: 'b.jpg' }] };
      attemptStore.set('op-hy:svc-hy-commit', { body: localDraftB, summary: 'Local B' });
      const remoteHoldA = {
        id: 'stg-remote-commit',
        status: 'pending',
        idempotencyKey: 'k-remote-a',
        sendAfter: '2026-12-02T10:00:05.000Z',
        submittedBody: { idempotencyKey: 'k-remote-a', technicianNotes: 'Remote hold A' },
      };
      const request = vi.fn(async (url) => {
        if (url.includes('/stage-complete/status')) {
          return {
            ok: true,
            staged: {
              ...remoteHoldA,
              status: 'committed',
              serviceRecordId: 'rec-a',
              result: { success: true, serviceRecordId: 'rec-a' },
            },
          };
        }
        return {};
      });

      const { result } = renderHook(() => useFastCompleteSubmit({
        base: '/admin/dispatch/svc-hy-commit',
        request,
        serviceId: 'svc-hy-commit',
        operatorId: 'op-hy',
        undoSend: {
          enabled: true,
          acceptNew: true,
          holdSeconds: 60,
          pending: remoteHoldA,
        },
      }));

      await act(async () => {});
      expect(result.current.staged?.id).toBe('stg-remote-commit');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5300);
      });
      expect(result.current.done?.response).toEqual(expect.objectContaining({ serviceRecordId: 'rec-a' }));
      expect(attemptStore.get('op-hy:svc-hy-commit')?.body).toEqual(localDraftB);
    } finally {
      vi.useRealTimers();
    }
  });

  test('persists recovered confirmation draft before cancelling hold and keeps hold visible if storage fails', async () => {
    const recoveredBody = { idempotencyKey: 'k-confirm-save', technicianNotes: 'Confirm notes' };
    const callOrder = [];
    const request = vi.fn(async (url) => {
      if (url.endsWith('/stage-complete/cancel')) {
        callOrder.push('cancel');
        expect(attemptStore.get('op-conf:svc-conf-save')?.body).toBeTruthy();
        return { ok: true, cancelled: true, staged: { id: 'stg-conf-save', status: 'cancelled' } };
      }
      return {};
    });

    const { result } = renderHook(() => useFastCompleteSubmit({
      base: '/admin/dispatch/svc-conf-save',
      request,
      serviceId: 'svc-conf-save',
      operatorId: 'op-conf',
      confirmable: true,
      undoSend: {
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        pending: {
          id: 'stg-conf-save',
          status: 'failed',
          idempotencyKey: 'k-confirm-save',
          resultStatus: 409,
          result: { code: 'report_rules_review', error: 'Check wording' },
          submittedBody: recoveredBody,
        },
      },
    }));

    await act(async () => {});
    expect(callOrder).toEqual(['cancel']);
    expect(result.current.prompt).toEqual({ code: 'report_rules_review', message: 'Check wording' });
    const storedAfter = attemptStore.get('op-conf:svc-conf-save')?.body;
    expect(storedAfter).toEqual({ ...recoveredBody, idempotencyKey: expect.any(String) });
    expect(storedAfter.idempotencyKey).not.toBe('k-confirm-save');

    putFastCompletionAttempt.mockResolvedValueOnce(false);
    const blockedReq = vi.fn(async () => ({}));
    const { result: blocked } = renderHook(() => useFastCompleteSubmit({
      base: '/admin/dispatch/svc-conf-blocked',
      request: blockedReq,
      serviceId: 'svc-conf-blocked',
      operatorId: 'op-conf',
      confirmable: true,
      undoSend: {
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        pending: {
          id: 'stg-conf-blocked',
          status: 'failed',
          idempotencyKey: 'k-confirm-blocked',
          resultStatus: 409,
          result: { code: 'report_rules_review', error: 'Check wording' },
          submittedBody: { idempotencyKey: 'k-confirm-blocked', technicianNotes: 'Blocked confirm' },
        },
      },
    }));

    await act(async () => {});
    expect(blockedReq).not.toHaveBeenCalled();
    expect(blocked.current.staged?.id).toBe('stg-conf-blocked');
    expect(blocked.current.prompt).toBeNull();
  });

  test('preserves recovered draft when undoing a hold started from Retry completion', async () => {
    const savedRetryBody = {
      idempotencyKey: 'k-retried',
      technicianNotes: 'Recovered before retry',
      chemicals: [{ productId: 'chem-r', amount: '1 oz' }],
      photos: [{ key: 'r.jpg' }],
    };
    attemptStore.set('op-r:svc-retry-undo', { body: savedRetryBody, summary: 'Retry visit' });
    const request = vi.fn(async (url) => {
      if (url.endsWith('/stage-complete')) {
        return {
          ok: true,
          staged: {
            id: 'stg-retried',
            status: 'pending',
            idempotencyKey: 'k-retried',
            sendAfter: '2026-12-02T10:01:00.000Z',
            submittedBody: savedRetryBody,
          },
        };
      }
      if (url.endsWith('/stage-complete/cancel')) {
        return { ok: true, cancelled: true, staged: { id: 'stg-retried', status: 'cancelled' } };
      }
      return {};
    });

    const { result } = renderHook(() => useFastCompleteSubmit({
      base: '/admin/dispatch/svc-retry-undo',
      request,
      serviceId: 'svc-retry-undo',
      operatorId: 'op-r',
      undoSend: { enabled: true, acceptNew: true, holdSeconds: 60 },
    }));

    await act(async () => {});
    expect(result.current.restored).toBe(true);

    await act(async () => {
      await result.current.retry();
    });
    expect(result.current.staged?.id).toBe('stg-retried');

    await act(async () => {
      await result.current.cancelStaged();
    });
    expect(result.current.staged).toBeNull();
    expect(result.current.restored).toBe(true);
    expect(result.current.retryPending).toBe(true);
    const savedAfter = attemptStore.get('op-r:svc-retry-undo')?.body;
    expect(savedAfter).toEqual({
      ...savedRetryBody,
      idempotencyKey: expect.any(String),
    });
    expect(savedAfter.idempotencyKey).not.toBe('k-retried');
  });

  test('preserves competing local saved draft without cancelling when hydrated remote hold hits confirmation error', async () => {
    const localDraftB = { idempotencyKey: 'k-comp-b', technicianNotes: 'Unsent local notes B', photos: [{ key: 'b.jpg' }] };
    attemptStore.set('op-comp:svc-comp-conf', { body: localDraftB, summary: 'Local B' });
    const request = vi.fn(async () => ({ ok: true }));

    const { result } = renderHook(() => useFastCompleteSubmit({
      base: '/admin/dispatch/svc-comp-conf',
      request,
      serviceId: 'svc-comp-conf',
      operatorId: 'op-comp',
      confirmable: true,
      undoSend: {
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        pending: {
          id: 'stg-comp-a',
          status: 'failed',
          idempotencyKey: 'k-comp-a',
          resultStatus: 409,
          result: { code: 'report_rules_review', error: 'Remote report review' },
          submittedBody: { idempotencyKey: 'k-comp-a', technicianNotes: 'Remote report A' },
        },
      },
    }));

    await act(async () => {});
    expect(request).not.toHaveBeenCalled();
    expect(result.current.prompt).toBeNull();
    expect(result.current.staged?.id).toBe('stg-comp-a');
    expect(attemptStore.get('op-comp:svc-comp-conf')?.body).toEqual(localDraftB);
  });

  test('retains recovered draft and rotates idempotencyKey on 409 stage_cancelled so next Retry succeeds', async () => {
    const staleDraft = {
      idempotencyKey: 'k-stale-cancel',
      technicianNotes: 'Lost cancel response notes',
      chemicals: [{ productId: 'chem-sc', amount: '2 oz' }],
      photos: [{ key: 'sc.jpg' }],
    };
    attemptStore.set('op-sc:svc-sc-retry', { body: staleDraft, summary: 'SC retry visit' });
    const seenKeys = [];
    const request = vi.fn(async (url, opts) => {
      const parsed = JSON.parse(opts.body);
      seenKeys.push(parsed.idempotencyKey);
      if (parsed.idempotencyKey === 'k-stale-cancel') {
        throw Object.assign(new Error('Already cancelled'), { status: 409, code: 'stage_cancelled' });
      }
      return {
        ok: true,
        staged: {
          id: 'stg-sc-fresh',
          status: 'pending',
          idempotencyKey: parsed.idempotencyKey,
          sendAfter: '2026-12-02T10:01:00.000Z',
          submittedBody: parsed,
        },
      };
    });

    const { result } = renderHook(() => useFastCompleteSubmit({
      base: '/admin/dispatch/svc-sc-retry',
      request,
      serviceId: 'svc-sc-retry',
      operatorId: 'op-sc',
      undoSend: { enabled: true, acceptNew: true, holdSeconds: 60 },
    }));

    await act(async () => {});
    expect(result.current.restored).toBe(true);

    await act(async () => {
      await result.current.retry();
    });
    expect(result.current.staged).toBeNull();
    expect(result.current.restored).toBe(true);
    expect(result.current.retryPending).toBe(true);
    expect(result.current.errorCode).toBe('stage_cancelled');
    const rotatedDraft = attemptStore.get('op-sc:svc-sc-retry')?.body;
    expect(rotatedDraft).toEqual({
      ...staleDraft,
      idempotencyKey: expect.any(String),
    });
    expect(rotatedDraft.idempotencyKey).not.toBe('k-stale-cancel');

    await act(async () => {
      await result.current.retry();
    });
    expect(seenKeys).toEqual(['k-stale-cancel', rotatedDraft.idempotencyKey]);
    expect(result.current.staged?.id).toBe('stg-sc-fresh');
  });
});
