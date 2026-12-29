// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import RecruitingPage from './RecruitingPage';

// The applicant dialog's contact and pre-hire tools. The phone number and the email are lines beside their marks, as
// on the Team roster (rule 23). Text and Edit are a pair that shares the phone width. The pre-hire tools are one row
// that slides sideways when it would wrap (the owner's button rule), in the one action style (yellow; ghost only for
// a way out), with one width per row (the owner's equal-width ruling, `u-action-row`).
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
    _resetAdminReadCacheForTests();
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

  it('shows the phone number and the email as lines beside their marks, then Text and Edit as a yellow pair', async () => {
    const dialog = await openApplicant();
    const call = within(dialog).getByRole('link', { name: '(941) 555-0142' });
    expect(call).toHaveAttribute('href', 'tel:9415550142');
    expect(call.querySelector('img')).toHaveAttribute('src', '/integrations/phone.svg');
    const email = within(dialog).getByRole('link', { name: 'sample@example.com' });
    expect(email).toHaveAttribute('href', 'https://mail.google.com/mail/?view=cm&fs=1&to=sample%40example.com');
    expect(email).toHaveAttribute('target', '_blank');
    expect(email.querySelector('img')).toHaveAttribute('src', '/integrations/gmail.svg');
    for (const line of [call, email]) expect(line).not.toHaveClass('ui-btn-primary');

    const row = within(dialog).getByRole('group', { name: 'Contact' });
    expect(names(row)).toEqual(['Text', 'Edit']);
    expect(row).toHaveClass('u-action-row');
    for (const control of row.querySelectorAll('a, button')) expect(control).toHaveClass('ui-btn-primary', 'max-md:flex-1');
    expect(within(row).getByRole('link', { name: 'Text' })).toHaveAttribute('href', 'sms:9415550142');
    expect(within(dialog).getByText('Reviewed')).toBeInTheDocument();
    expect(within(dialog).getByText('Bradenton')).toBeInTheDocument();
  });

  it('names the applicant alone in the title, and the role only when it is not technician', async () => {
    const dialog = await openApplicant();
    expect(within(dialog).getByRole('heading', { name: 'Sample Applicant' })).toBeInTheDocument();
    expect(within(dialog).queryByText(/Technician/)).not.toBeInTheDocument();
  });

  it('swaps the contact lines for the form while editing, and back on Cancel', async () => {
    const dialog = await openApplicant();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit' }));
    expect(within(dialog).queryByRole('group', { name: 'Contact' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: '(941) 555-0142' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('form', { name: 'Contact' })).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Phone')).toHaveValue('9415550142');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(within(dialog).getByRole('group', { name: 'Contact' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('form', { name: 'Contact' })).not.toBeInTheDocument();
  });

  it('puts Copy name, the Part 2 form and the six public lookups in one sliding row', async () => {
    const dialog = await openApplicant();
    const row = within(dialog).getByRole('group', { name: 'Pre-hire tools' });
    expect(names(row)).toEqual([
      'Copy', 'Part 2 + MVR form', 'FDACS licenses', 'NSOPW sex offender',
      'Manatee clerk', 'Sarasota clerk', 'Charlotte clerk', 'FDLE ($25)',
    ]);
    expect(row.querySelector('svg')).toBeNull(); // words only
    expect(row).toHaveClass('u-mobile-slider', 'u-action-row');
    for (const control of row.querySelectorAll('a, button')) expect(control).toHaveClass('ui-btn-primary');
    expect(within(row).getByRole('link', { name: 'FDACS licenses' })).toHaveAttribute('target', '_blank');
  });

  it('gives each check a white Note button, and the open note real labels and an X', async () => {
    const dialog = await openApplicant();
    const notes = within(dialog).getAllByRole('button', { name: 'Note' });
    expect(notes).toHaveLength(5);
    // Five rows repeat the button, so it is the white row button: the tick is the row's main action.
    for (const note of notes) expect(note).not.toHaveClass('ui-btn-primary');
    const item = notes[0].closest('li');
    expect(item).not.toHaveClass('rounded-[14px]'); // a hairline row, not a box in a box
    fireEvent.click(notes[0]);
    expect(within(item).getByText('Initials')).toBeInTheDocument();
    expect(within(item).getByText('Note')).toBeInTheDocument();
    expect(within(item).getByLabelText(/initials$/)).not.toHaveAttribute('placeholder');
    expect(within(item).getByLabelText(/note$/)).not.toHaveAttribute('placeholder');
    expect(within(item).getByRole('button', { name: 'Close' })).not.toHaveClass('ui-btn-primary');
  });

  it('keeps the statute line under each check and the privacy note word for word', async () => {
    const dialog = await openApplicant();
    expect(within(dialog).getByText('F.S. 768.096(1)(c)-(d) & DPPA written authorization before pulling records')).toBeInTheDocument();
    expect(within(dialog).getByText('Phone or in-person interview before final offer (F.S. 768.096(1)(e))')).toBeInTheDocument();
    expect(within(dialog).getByText('Run paid checks ($25 FDLE + $10 FL MVR) on your top 1–2 finalists only. Store signed forms and PDFs in your locked Staff Documents folder. Never enter SSNs, birth dates, or criminal details here.')).toBeInTheDocument();
  });

  it('draws the blocks of the applicant under hairlines, with no box inside the pop-up', async () => {
    const dialog = await openApplicant();
    expect(dialog.querySelector('.ui-dialog-body, [class*="overflow-y-auto"]').querySelector('[class*="rounded-[14px]"]')).toBeNull();
    expect(within(dialog).getByTestId('prehire-vetting-section').tagName).toBe('SECTION');
  });
});
