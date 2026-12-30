// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FieldFindingPhotoCard, { hasFieldFindingPhoto } from './FieldFindingPhotoCard';
import { pdfVisualFailureCount } from './ExclusionWorkDiagram';
import FieldFindingPreviewCard from '../admin/FieldFindingPreviewCard';
import FieldFindingSendSection, { defaultYardFindingScheduleLocal } from '../admin/FieldFindingSendSection';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_PHOTO = {
  photoId: '11111111-2222-4333-8444-555555555555',
  photoUrl: 'https://signed.example/yard-finding.jpg',
  serviceKey: 'lawn_care',
  serviceLabel: 'Lawn Care',
  observationLabel: 'Weeds spreading in lawn',
  serviceDate: '2026-12-15',
  visitWeekday: 'Tuesday',
};

describe('FieldFindingPhotoCard (Web + PDF)', () => {
  it('renders approved yard photo across card and document variants with neutral caption and visit weekday', () => {
    expect(hasFieldFindingPhoto(null)).toBe(false);
    expect(hasFieldFindingPhoto(SAMPLE_PHOTO)).toBe(true);

    const { unmount } = render(<FieldFindingPhotoCard photo={{ ...SAMPLE_PHOTO, preview: true }} variant="card" />);
    const card = screen.getByTestId('field-finding-photo-card');
    expect(card).toHaveTextContent('What we spotted on your property');
    expect(card).toHaveTextContent('Weeds spreading in lawn');
    expect(card).toHaveTextContent('Spotted during your visit on Tuesday · Lawn Care');
    expect(screen.getByTestId('field-finding-preview-note')).toHaveTextContent('Staff preview');
    unmount();

    render(<FieldFindingPhotoCard photo={SAMPLE_PHOTO} variant="document" />);
    const doc = screen.getByTestId('doc-field-finding-photo');
    expect(doc).toHaveTextContent('What we spotted on your property');
    expect(doc).toHaveTextContent('Weeds spreading in lawn');
    expect(doc).toHaveTextContent('Spotted during your visit on Tuesday · Lawn Care');
  });

  it('hides broken image and reports failure into pdfVisualFailureCount', () => {
    const onImageError = vi.fn();
    render(<FieldFindingPhotoCard photo={SAMPLE_PHOTO} variant="document" onImageError={onImageError} />);
    const img = screen.getByRole('img', { name: 'Weeds spreading in lawn' });
    fireEvent.error(img);
    expect(onImageError).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('doc-field-finding-photo')).toBeNull();
    expect(pdfVisualFailureCount({ fieldFindingPhoto: SAMPLE_PHOTO, fieldFindingFailed: true, satelliteFailed: false })).toBe(1);
    expect(pdfVisualFailureCount({ fieldFindingPhoto: SAMPLE_PHOTO, fieldFindingFailed: false, satelliteFailed: false })).toBe(0);
  });
});

describe('FieldFindingSendSection & FieldFindingPreviewCard gated admin controls', () => {
  it('computes 9:00 AM ET datetime-local default for draft yard-finding estimates only', () => {
    expect(defaultYardFindingScheduleLocal({ status: 'draft', fieldFinding: { defaultScheduledAt: '2026-12-16T14:00:00.000Z' } })).toBe('2026-12-16T09:00');
    expect(defaultYardFindingScheduleLocal({ status: 'sent', fieldFinding: { defaultScheduledAt: '2026-12-16T14:00:00.000Z' } })).toBe('');
  });

  it('renders third-party payer warning, photo toggle, caption select, Remove photo, and Send now instead', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, fieldFinding: { showPhotoToCustomer: true, photoRemoved: false, observationKey: 'spreading_weeds', observationLabel: 'Weeds spreading in lawn' } }),
    });
    const onSendNow = vi.fn();
    const onUpdated = vi.fn();
    render(
      <FieldFindingSendSection
        estimateId="est-77"
        locked={false}
        scheduledAt="2026-12-16T09:00"
        onSendNow={onSendNow}
        onResetSchedule={vi.fn()}
        onUpdated={onUpdated}
        preview={{
          status: 'sent',
          fieldFinding: {
            isYardFinding: true,
            gateMode: 'pilot',
            hasPhoto: true,
            photoUrl: 'https://signed.example/yard.jpg',
            showPhotoToCustomer: false,
            photoRemoved: false,
            observationKey: 'spreading_weeds',
            observationChoices: { spreading_weeds: 'Weeds spreading in lawn', thin_brown_turf: 'Thin or brown lawn areas' },
            defaultScheduledAt: '2026-12-16T14:00:00.000Z',
            thirdPartyPayerWarning: 'Different payer or rental property on file — confirm photo privacy before showing to customer.',
            marketingSmsBlockReason: 'Customer has not opted in to marketing texts for this phone number.',
          },
        }}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/Different payer or rental/i);
    expect(screen.getByRole('status')).toHaveTextContent(/Marketing text unavailable/i);

    expect(screen.getByRole('checkbox')).toBeDisabled();
    fireEvent.load(screen.getByAltText('Yard finding photo'));
    expect(screen.getByRole('checkbox')).not.toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/estimates/est-77/field-finding-photo',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ showPhotoToCustomer: true }) }),
    ));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));

    // Off until the first save has finished.
    const removePhoto = screen.getByRole('button', { name: 'Remove photo from customer view' });
    await waitFor(() => expect(removePhoto).toBeEnabled());
    fireEvent.click(removePhoto);
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/admin/estimates/est-77/field-finding-photo',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ removePhoto: true }) }),
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Send now instead' }));
    expect(onSendNow).toHaveBeenCalledTimes(1);
  });

  it('FieldFindingPreviewCard stays read-only on drafts/sent and offers takedown-only Remove photo on accepted estimates', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, fieldFinding: { showPhotoToCustomer: false, photoRemoved: true } }),
    });
    const setFromEdit = vi.fn();
    const baseFinding = {
      serviceKey: 'lawn_care',
      serviceLabel: 'Lawn Care',
      hasPhoto: true,
      photoUrl: 'https://signed.example/yard.jpg',
      showPhotoToCustomer: false,
      gateMode: 'pilot',
    };
    const { rerender } = render(
      <FieldFindingPreviewCard state={{ est: baseFinding, setFromEdit }} editMode={{ id: 'est-9', status: 'draft' }} />,
    );
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove photo from customer view' })).toBeNull();
    expect(screen.getByText(/inspect and enable in Send/i)).toBeInTheDocument();

    rerender(
      <FieldFindingPreviewCard state={{ est: { ...baseFinding, showPhotoToCustomer: true }, setFromEdit }} editMode={{ id: 'est-9', status: 'accepted' }} />,
    );
    expect(screen.getByText(/approved for customer view/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo from customer view' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/estimates/est-9/field-finding-photo',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ removePhoto: true }) }),
    ));
    expect(setFromEdit).toHaveBeenCalledWith(expect.objectContaining({ photoRemoved: true, showPhotoToCustomer: false }));

    rerender(
      <FieldFindingPreviewCard state={{ est: { ...baseFinding, gateMode: 'off' }, setFromEdit }} editMode={{ id: 'est-9', status: 'draft' }} />,
    );
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText(/Office preview only/)).toBeInTheDocument();
  });
});
