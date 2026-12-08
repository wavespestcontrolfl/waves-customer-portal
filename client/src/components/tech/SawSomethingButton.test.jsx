// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import SawSomethingButton from './SawSomethingButton';

vi.mock('./DictationButton', () => ({
  default: ({ onPendingChange }) => (
    <button type="button" onClick={() => onPendingChange?.(true)}>Start Mic</button>
  ),
}));
vi.mock('../../lib/adminAuth', () => ({ getAdminAuthToken: () => 'tok-123' }));

describe('SawSomethingButton', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders dialog above the completion sheet overlay (z-index > 1000) and disables Send while dictation is pending', () => {
    render(<SawSomethingButton service={{ id: '33333333-3333-4333-8333-333333333333' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Saw something/i }));
    const dialog = screen.getByRole('dialog');
    expect(Number(dialog.style.zIndex)).toBeGreaterThan(1000);
    expect(screen.getByRole('button', { name: /Send to office/i })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Start Mic/i }));
    expect(screen.getByRole('button', { name: /Send to office/i })).toBeDisabled();
  });

  it('opens dialog, shows owner-approval note for Recheck, and posts to /api/admin/field-ai/saw-something', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, flagId: 'f-1', tag: 'recheck', needsOwnerApproval: true }),
    });

    render(<SawSomethingButton service={{ id: '33333333-3333-4333-8333-333333333333' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Saw something/i }));
    fireEvent.click(screen.getByRole('button', { name: /Recheck/i }));
    expect(screen.getByText(/wait for owner approval before booking/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Short note for office/i), { target: { value: 'Front patch brown' } });
    fireEvent.click(screen.getByRole('button', { name: /Send to office/i }));

    await waitFor(() => expect(screen.getByText(/Sent to office for review/i)).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/field-ai/saw-something', expect.objectContaining({
      method: 'POST',
    }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({
      serviceId: '33333333-3333-4333-8333-333333333333',
      tag: 'recheck',
      note: 'Front patch brown',
    });
  });
});
