// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../AddressAutocomplete', async () => {
  const actual = await vi.importActual('../AddressAutocomplete');
  return {
    ...actual,
    default: ({ id, value, onChange, onSelect, placeholder, disabled, required }) => (
      <input
        id={id}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        required={required}
        onChange={(e) => {
          onChange(e.target.value);
          if (e.target.value.includes('Bradenton')) {
            onSelect?.({
              formatted: e.target.value,
              line1: e.target.value.split(',')[0].trim(),
              city: 'Bradenton',
              state: 'FL',
              zip: '34209',
            });
          } else if (e.target.value.includes('Sarasota')) {
            onSelect?.({
              formatted: e.target.value,
              line1: e.target.value.split(',')[0].trim(),
              city: 'Sarasota',
              state: 'FL',
              zip: '34231',
            });
          }
        }}
      />
    ),
  };
});

import TechWalkupHandPhoneFlow, {
  WALKUP_DRAFT_TTL_MS,
  loadWalkupDraft,
  walkupDraftStorageKey,
} from './TechWalkupHandPhoneFlow';
import { clearStaffDeviceData } from '../../lib/adminAuth';

beforeEach(() => {
  localStorage.clear();
  window.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('TechWalkupHandPhoneFlow', () => {
  it('restores a fresh draft within 15 minutes, drops expired drafts, scopes per staff, and clears on clearStaffDeviceData()', () => {
    const now = 1_700_000_000_000;
    const keyA = walkupDraftStorageKey('staff-a');
    localStorage.setItem(keyA, JSON.stringify({
      savedAt: now - 5 * 60 * 1000,
      staffId: 'staff-a',
      fields: { firstName: 'Jane', idempotencyKey: 'key-fresh' },
    }));
    const fresh = loadWalkupDraft(now, 'staff-a');
    expect(fresh.firstName).toBe('Jane');
    expect(fresh.idempotencyKey).toBe('key-fresh');

    // Different staff account never sees staff-a's draft.
    const otherStaff = loadWalkupDraft(now, 'staff-b');
    expect(otherStaff.firstName).toBe('');
    expect(otherStaff.idempotencyKey).not.toBe('key-fresh');

    // clearStaffDeviceData() wipes walk-up drafts on sign-out / 401.
    clearStaffDeviceData();
    expect(localStorage.getItem(keyA)).toBeNull();

    localStorage.setItem(keyA, JSON.stringify({
      savedAt: now - WALKUP_DRAFT_TTL_MS - 1000,
      staffId: 'staff-a',
      fields: { firstName: 'Stale', idempotencyKey: 'key-stale' },
    }));
    const expired = loadWalkupDraft(now, 'staff-a');
    expect(expired.firstName).toBe('');
    expect(expired.idempotencyKey).not.toBe('key-stale');
  });

  it('requires email when I am typing for them is checked', () => {
    render(<TechWalkupHandPhoneFlow open onClose={() => {}} onProceedToEstimate={() => {}} />);
    const emailInput = screen.getByLabelText(/^Email$/i);
    expect(emailInput).not.toBeRequired();

    fireEvent.click(screen.getByLabelText(/I'm typing for them/i));
    expect(screen.getByLabelText(/Email \(required for email-only\)/i)).toBeRequired();
  });

  it('reuses the same idempotencyKey across retry on weak signal, clears draft on success, and opens hand-back step', async () => {
    const sentBodies = [];
    const fetchMock = vi.fn()
      .mockImplementationOnce(async (_url, opts) => {
        sentBodies.push(JSON.parse(opts.body));
        throw new Error('Network error');
      })
      .mockImplementationOnce(async (_url, opts) => {
        sentBodies.push(JSON.parse(opts.body));
        return {
          ok: true,
          json: async () => ({ ok: true, intakeId: 'intake-42', expiresAt: '2026-12-21T20:00:00Z' }),
        };
      });
    vi.stubGlobal('fetch', fetchMock);

    const onProceed = vi.fn();
    const draftKey = walkupDraftStorageKey('staff-1');
    render(<TechWalkupHandPhoneFlow open staffId="staff-1" onClose={() => {}} onProceedToEstimate={onProceed} />);

    fireEvent.change(screen.getByLabelText(/First name/i), { target: { value: 'Alex' } });
    fireEvent.change(screen.getByLabelText(/Last name/i), { target: { value: 'Rivera' } });
    fireEvent.change(screen.getByLabelText(/Mobile phone/i), { target: { value: '9415550199' } });
    fireEvent.change(screen.getByLabelText(/Home address/i), { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });

    expect(localStorage.getItem(draftKey)).toContain('Alex');

    fireEvent.click(screen.getByRole('button', { name: 'Get my quote' }));
    await waitFor(() => expect(screen.getByText(/Network error/i)).toBeInTheDocument());
    expect(localStorage.getItem(draftKey)).toContain('Alex');

    fireEvent.click(screen.getByRole('button', { name: 'Get my quote' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Hand the phone back' })).toBeInTheDocument());

    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0].idempotencyKey).toBe(sentBodies[1].idempotencyKey);
    expect(localStorage.getItem(draftKey)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Build estimate' }));
    expect(onProceed).toHaveBeenCalledWith('intake-42');
  });

  it('clears the saved draft on Cancel', () => {
    const onClose = vi.fn();
    const draftKey = walkupDraftStorageKey('staff-1');
    render(<TechWalkupHandPhoneFlow open staffId="staff-1" onClose={onClose} onProceedToEstimate={() => {}} />);

    fireEvent.change(screen.getByLabelText(/First name/i), { target: { value: 'Sam' } });
    expect(localStorage.getItem(draftKey)).toContain('Sam');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(localStorage.getItem(draftKey)).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('clears the previous unit when selecting a different property but keeps it for the same property', () => {
    render(<TechWalkupHandPhoneFlow open staffId="staff-1" onClose={() => {}} onProceedToEstimate={() => {}} />);

    const addressInput = screen.getByLabelText(/Home address/i);
    const unitInput = screen.getByLabelText(/Unit \/ Apt/i);

    fireEvent.change(addressInput, { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    fireEvent.change(unitInput, { target: { value: 'Apt 4B' } });
    expect(unitInput).toHaveValue('Apt 4B');

    // Re-selecting the same property preserves the manually entered unit.
    fireEvent.change(addressInput, { target: { value: '123 Palm Ave, Bradenton, FL 34209' } });
    expect(unitInput).toHaveValue('Apt 4B');

    // Selecting a different property clears the stale unit.
    fireEvent.change(addressInput, { target: { value: '999 Oak Blvd, Sarasota, FL 34231' } });
    expect(unitInput).toHaveValue('');
  });
});
