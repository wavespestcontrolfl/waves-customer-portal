// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RecruitingPage from './RecruitingPage';

// The applicant dialog's contact actions and pre-hire tools: each set is one row that slides sideways when it
// would wrap (the owner's button rule), in the one action style (yellow; ghost only for a way out), with one
// width per row (the owner's equal-width ruling, `u-action-row`).
// Synthetic applicant only.
const json = (body) => ({ ok: true, json: async () => body });
const DETAIL = {
  id: 'app-1',
  role: 'technician',
  status: 'reviewed',
  language: 'en',
  contact_snapshot: { name: 'Sample Applicant', phone: '9415550142', email: 'sample@example.com', city: 'Bradenton' },
  answers: {},
  ai_score: 80,
  ai_recommendation: 'strong',
  ai_screen: null,
  comms_history: [],
  prehire_checks: {},
  created_at: '2026-12-19T14:10:00Z',
};

async function openApplicant() {
  render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
  fireEvent.click(await screen.findByText('Sample Applicant'));
  return screen.findByRole('dialog', { name: /Sample Applicant/ });
}

const names = (group) => [...group.querySelectorAll('a, button')].map((control) => control.textContent.trim());

describe('Recruiting applicant dialog rows', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'synthetic-token');
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.includes('/admin/careers?status=')) {
        return json({ applications: [{ ...DETAIL, status: 'new' }], counts: { new: 1 } });
      }
      if (url.endsWith('/admin/careers/app-1')) return json({ application: DETAIL });
      return json({});
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('puts call, text, email and Edit contact in one sliding row, with the stage and town above it', async () => {
    const dialog = await openApplicant();
    const row = within(dialog).getByRole('group', { name: 'Contact' });
    expect(names(row)).toEqual(['(941) 555-0142', 'Text', 'sample@example.com', 'Edit contact']);
    expect(row).toHaveClass('u-mobile-slider', 'u-action-row');
    for (const control of row.querySelectorAll('a, button')) expect(control).toHaveClass('ui-btn-primary');
    expect(within(row).queryByText('Reviewed')).not.toBeInTheDocument();
    expect(within(row).queryByText('Bradenton')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Reviewed')).toBeInTheDocument();
    expect(within(dialog).getByText('Bradenton')).toBeInTheDocument();
  });

  it('swaps the contact row for the editor while editing, and back on Cancel', async () => {
    const dialog = await openApplicant();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit contact' }));
    expect(within(dialog).queryByRole('group', { name: 'Contact' })).not.toBeInTheDocument();
    expect(within(dialog).getByText('Edit contact details')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(within(dialog).getByRole('group', { name: 'Contact' })).toBeInTheDocument();
    expect(within(dialog).queryByText('Edit contact details')).not.toBeInTheDocument();
  });

  it('puts Copy name, the Part 2 form and the six public lookups in one sliding row', async () => {
    const dialog = await openApplicant();
    const row = within(dialog).getByRole('group', { name: 'Pre-hire tools' });
    expect(names(row)).toEqual([
      'Copy name', 'Part 2 + MVR form', 'FDACS Licenses', 'NSOPW Sex Offender',
      'Manatee Clerk', 'Sarasota Clerk', 'Charlotte Clerk', 'FDLE ($25)',
    ]);
    expect(row).toHaveClass('u-mobile-slider', 'u-action-row');
    for (const control of row.querySelectorAll('a, button')) expect(control).toHaveClass('ui-btn-primary');
    expect(within(row).getByRole('link', { name: /FDACS Licenses/ })).toHaveAttribute('target', '_blank');
  });

  it('shows Add note as an action and its Close as a way out', async () => {
    const dialog = await openApplicant();
    const [addNote] = within(dialog).getAllByRole('button', { name: 'Add note' });
    expect(addNote).toHaveClass('ui-btn-primary');
    const item = addNote.closest('li');
    fireEvent.click(addNote);
    expect(within(item).getByRole('button', { name: 'Close' })).not.toHaveClass('ui-btn-primary');
  });
});
