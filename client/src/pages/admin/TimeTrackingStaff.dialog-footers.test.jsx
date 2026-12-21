// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AddShiftDialog, EditEntryDialog } from './staff/EntryDialogs';
import { TechnicianFormDialog } from './staff/TeamForm';
import { CapabilitiesDialog, HireStaffDialog } from './staff/TeamDialogs';
import { EditDocumentDialog, UploadDocumentDialog } from './staff/DocumentForms';

// Capabilities reads its rows when it opens; the read stays pending, so its footer renders without a network.
vi.mock('./staff/staffShared', async (importOriginal) => ({ ...(await importOriginal()), adminFetch: vi.fn(() => new Promise(() => {})) }));

// UI contract rule 1: on a phone, keep essential controls clear of the bottom 140 px, where Safari's bars and
// the home gesture sit. These dialogs fill a phone screen, so each footer carries the phone padding the other
// admin dialogs use. jsdom lays nothing out, so the test reads the footer each dialog renders.
const PHONE_FOOTER = 'max-md:portrait:pb-[140px]';
const footerOf = (name) => screen.getByRole('button', { name }).closest('.ui-dialog-footer');

describe('Staff dialogs on a phone', () => {
  afterEach(cleanup);

  it('Hire keeps its buttons clear of the bottom 140 px', () => {
    render(<HireStaffDialog tech={{ id: 't1', name: 'Sample Alpha' }} error="" submitting={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(footerOf('Hire')).toHaveClass(PHONE_FOOTER);
  });

  it('Edit time entry keeps its buttons clear of the bottom 140 px', () => {
    const entry = { id: 'e1', entry_type: 'shift', clock_in: '2026-12-15T12:02:00.000Z', clock_out: '2026-12-15T21:15:00.000Z' };
    render(<EditEntryDialog entry={entry} onClose={vi.fn()} onSave={vi.fn()} />);
    expect(footerOf('Save changes')).toHaveClass(PHONE_FOOTER);
  });

  it('Add missed shift keeps its buttons clear of the bottom 140 px', () => {
    render(<AddShiftDialog techs={[{ id: 't1', name: 'Sample Alpha' }]} defaultTechId="t1" onClose={vi.fn()} onSave={vi.fn()} />);
    expect(footerOf('Add shift')).toHaveClass(PHONE_FOOTER);
  });

  it('Capabilities keeps its buttons clear of the bottom 140 px', () => {
    render(<CapabilitiesDialog tech={{ id: 't1', name: 'Sample Alpha' }} onClose={vi.fn()} onSaved={vi.fn()} showToast={vi.fn()} />);
    expect(footerOf('Save')).toHaveClass(PHONE_FOOTER);
  });

  it('Add technician keeps its buttons clear of the bottom 140 px', () => {
    const gates = { workDaysEnabled: true, shiftHoursEnabled: true, googleSigninEnabled: true };
    render(<TechnicianFormDialog tech={null} techs={[]} gates={gates} isAdmin onClose={vi.fn()} onSaved={vi.fn()} showToast={vi.fn()} />);
    expect(footerOf('Add')).toHaveClass(PHONE_FOOTER);
  });

  it('Upload document keeps its buttons clear of the bottom 140 px', () => {
    render(<UploadDocumentDialog techs={[]} onClose={vi.fn()} onUploaded={vi.fn()} showToast={vi.fn()} />);
    expect(footerOf('Upload')).toHaveClass(PHONE_FOOTER);
  });

  it('Edit document keeps its buttons clear of the bottom 140 px', () => {
    render(<EditDocumentDialog doc={{ id: 'd1', title: 'Vehicle policy', category: 'policy' }} techs={[]} onClose={vi.fn()} onSaved={vi.fn()} showToast={vi.fn()} />);
    expect(footerOf('Save')).toHaveClass(PHONE_FOOTER);
  });
});
