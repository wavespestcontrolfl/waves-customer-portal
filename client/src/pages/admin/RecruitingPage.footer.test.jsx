// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import RecruitingPage from './RecruitingPage';

// The applicant dialog's stage buttons: one row that slides sideways when it would wrap (the owner's button rule),
// the usual next stage first, and every Recruiting dialog footer clear of the bottom 140 px of a phone.
// Synthetic applicant only.
const PHONE_FOOTER = 'max-md:portrait:pb-[140px]';
const json = (body) => ({ ok: true, json: async () => body });
const DETAIL = {
  id: 'app-1',
  role: 'technician',
  status: 'reviewed',
  language: 'en',
  contact_snapshot: { name: 'Sample Applicant', phone: '9415550142', email: 'sample@example.com' },
  answers: {},
  ai_score: 80,
  ai_recommendation: 'strong',
  ai_screen: null,
  comms_history: [],
  created_at: '2026-12-19T14:10:00Z',
};
const PREVIEW = {
  status: 'interview',
  sending_enabled: true,
  templated: true,
  channels: { sms: { available: false, to: null, reason: 'no_phone' }, email: { available: false, to: null, reason: 'no_email' } },
  sms_body: '',
  email_subject: '',
  email_body: '',
  interview_url: null,
  offers: { held: false, draft: false, owner_only: false, stamp: '0'.repeat(32) },
};

async function openApplicant() {
  render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
  fireEvent.click(await screen.findByText('Sample Applicant'));
  return screen.findByRole('dialog', { name: /Sample Applicant/ });
}

describe('Recruiting applicant dialog footer', () => {
  beforeEach(() => {
    _resetAdminReadCacheForTests();
    localStorage.setItem('waves_admin_token', 'synthetic-token');
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.includes('/admin/careers?status=')) {
        return json({ applications: [{ ...DETAIL, status: 'new' }], counts: { new: 1 } });
      }
      if (url.includes('/stage-preview')) return json(PREVIEW);
      if (url.endsWith('/admin/careers/app-1')) return json({ application: DETAIL });
      return json({});
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('puts every other stage in one sliding row, the usual next stage first, with the X outside the footer', async () => {
    const dialog = await openApplicant();
    const row = await within(dialog).findByRole('group', { name: 'Move to stage' });
    const names = within(row).getAllByRole('button').map((button) => button.textContent);
    expect(names).toEqual(['Interview', 'New', 'Offer', 'Hired', 'Rejected', 'Withdrawn']);
    expect(row).toHaveClass('u-mobile-slider');
    expect(within(dialog).getByRole('button', { name: 'Close' }).closest('.ui-dialog-footer')).toBeNull();
  });

  it('keeps the applicant and stage dialog buttons clear of the bottom 140 px of a phone', async () => {
    const dialog = await openApplicant();
    expect((await within(dialog).findByRole('group', { name: 'Move to stage' })).closest('.ui-dialog-footer')).toHaveClass(PHONE_FOOTER);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Interview' }));
    const confirm = await screen.findByRole('button', { name: 'Move' });
    expect(confirm.closest('.ui-dialog-footer')).toHaveClass(PHONE_FOOTER);
  });

  it('shows the phone number formatted and the stage by its name', async () => {
    const dialog = await openApplicant();
    const call = within(dialog).getByRole('link', { name: '(941) 555-0142' });
    expect(call).toHaveAttribute('href', 'tel:9415550142');
    expect(within(dialog).getByText('Reviewed')).toBeInTheDocument();
    expect(within(dialog).queryByText('reviewed')).not.toBeInTheDocument();
  });
});
