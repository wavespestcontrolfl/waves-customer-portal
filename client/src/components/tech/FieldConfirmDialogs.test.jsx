// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VisualNotesPanel from './VisualNotesPanel';
import {
  ALREADY_LEFT_REVIEW_REASON,
  COMPLAINT_ON_SITE_REASON,
  pickFirstAskOptOutReasonAsync,
} from '../../lib/completion-review-timing';

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Field Waves ConfirmDialog & double-tap guards (PR B)', () => {
  it('VisualNotesPanel uses Waves ConfirmDialog (never window.confirm), cancels cleanly, and locks DELETE against double-tap', async () => {
    let resolveDelete;
    const deleteCalls = [];
    const nativeConfirm = vi.spyOn(window, 'confirm');
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (String(url).includes('/visual-moments/mom-1') && opts?.method === 'DELETE') {
        deleteCalls.push(url);
        return new Promise((resolve) => {
          resolveDelete = () => resolve({ ok: true, json: async () => ({ success: true }) });
        });
      }
      if (String(url).includes('/clip-week')) return { ok: true, json: async () => ({ enabled: false }) };
      return {
        ok: true,
        json: async () => ({
          moments: [
            {
              id: 'mom-1',
              tagLabel: 'Bugs Seen',
              mediaType: 'photo',
              visibilityStatus: 'internal_only',
              note: 'Ants by patio door',
              createdAt: '2026-12-21T14:00:00Z',
            },
          ],
        }),
      };
    }));

    render(<VisualNotesPanel service={{ id: 'svc-1' }} />);
    const removeBtn = await screen.findByRole('button', { name: 'Remove' });

    // First tap opens Waves ConfirmDialog; Cancel sends zero DELETE calls.
    fireEvent.click(removeBtn);
    expect(await screen.findByText('Remove this visual note?')).toBeInTheDocument();
    expect(nativeConfirm).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    expect(deleteCalls).toHaveLength(0);

    // Second tap + rapid double-tap on Remove button opens once, confirms once, sends exactly 1 DELETE.
    fireEvent.click(removeBtn);
    fireEvent.click(removeBtn);
    const confirmBtns = await screen.findAllByRole('button', { name: 'Remove' });
    // Dialog primary button is the last "Remove" button in DOM (portaled to body).
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);
    await waitFor(() => expect(deleteCalls).toHaveLength(1));

    await act(async () => { resolveDelete(); });
    expect(await screen.findByText('Visual note removed.')).toBeInTheDocument();
    expect(deleteCalls).toHaveLength(1);
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it('pickFirstAskOptOutReasonAsync awaits each opt-out question sequentially and stops on first Yes', async () => {
    const prompts = [];
    const secondYes = await pickFirstAskOptOutReasonAsync(
      [COMPLAINT_ON_SITE_REASON, ALREADY_LEFT_REVIEW_REASON],
      async (msg) => {
        prompts.push(msg);
        return prompts.length === 2;
      },
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toMatch(/already leave a Google review/);
    expect(prompts[1]).toMatch(/complaint on site/i);
    expect(secondYes).toBe(COMPLAINT_ON_SITE_REASON);

    const none = await pickFirstAskOptOutReasonAsync([COMPLAINT_ON_SITE_REASON], async () => false);
    expect(none).toBeNull();
  });
});
