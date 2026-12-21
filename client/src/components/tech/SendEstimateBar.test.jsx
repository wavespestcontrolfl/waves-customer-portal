// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useWrapUp } from './FastCompleteWrapUp';
import SendEstimateBar from './SendEstimateBar';
import { AdminPortalShellContext } from './fieldPortal';
import { fieldFindingContextFromContext } from './FastCompleteSpeedParts';
import { SavedView } from './FastCompleteParts';
import FieldFindingPreviewCard from '../admin/FieldFindingPreviewCard';

const SERVICE = { id: 'svc-10', customerId: 'cust-1', serviceType: 'Pest Control' };
const PHOTO_ID = '11111111-2222-4333-8444-555555555555';

let wrapUp;
function Harness({ request, service = SERVICE, ...opts }) {
  wrapUp = useWrapUp({ gate: true, service, request, base: '/admin/dispatch/svc-10', spotFlagEnabled: true, ...opts });
  return <SendEstimateBar wrapUp={wrapUp} />;
}

function makeRequest(uploadImpl = async () => ({ photoId: PHOTO_ID, photoUrl: 'https://signed.example/yard.jpg' })) {
  return vi.fn(async (path, options) => {
    if (path.endsWith('/field-finding-photo')) return uploadImpl(path, options);
    if (path.includes('/reentry-defaults')) return { exteriorMinutes: 0, interiorMinutes: 0 };
    if (path.startsWith('/admin/schedule/next-visit')) return { nextVisit: null };
    if (path.startsWith('/admin/reviews/send-time-preview')) return { schedulerEnabled: true };
    return {};
  });
}

const setRole = (role) => localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'op-1', role }));

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

describe('SendEstimateBar', () => {
  test('hidden for non-admin techs during Adam pilot, opens when server barEnabled is true, and hidden when spotFlagEnabled is false', () => {
    setRole('technician');
    const { rerender } = render(<Harness request={makeRequest()} />);
    expect(screen.queryByRole('region', { name: 'Send an estimate' })).toBeNull();

    rerender(<Harness request={makeRequest()} fieldFindingContext={{ ownedServiceKeys: [], hasGrassType: false, barEnabled: false }} />);
    expect(screen.queryByRole('region', { name: 'Send an estimate' })).toBeNull();

    rerender(<Harness request={makeRequest()} fieldFindingContext={{ ownedServiceKeys: [], hasGrassType: false, barEnabled: true }} />);
    expect(screen.getByRole('region', { name: 'Send an estimate' })).toBeTruthy();

    expect(fieldFindingContextFromContext({ fieldFindingContext: { ownedServiceKeys: ['pest_control'], hasGrassType: true, barEnabled: false } }))
      .toEqual({ ownedServiceKeys: ['pest_control'], hasGrassType: true, barEnabled: false });

    setRole('admin');
    rerender(<Harness request={makeRequest()} spotFlagEnabled={false} />);
    expect(screen.queryByRole('region', { name: 'Send an estimate' })).toBeNull();
  });

  test('scrolls estimate choices without changing the selection and explains unlisted work', () => {
    setRole('admin');
    render(<AdminPortalShellContext.Provider value="admin-shell-v2">
      <Harness request={makeRequest()} fieldFindingContext={{ ownedServiceKeys: [] }} />
    </AdminPortalShellContext.Provider>);
    const row = screen.getByRole('group', { name: 'estimate services' });
    Object.defineProperties(row, { scrollWidth: { value: 900 }, clientWidth: { value: 250 } });
    row.scrollBy = vi.fn();
    fireEvent.scroll(row);
    fireEvent.click(screen.getByRole('button', { name: 'Scroll estimate services right' }));
    expect(row.scrollBy).toHaveBeenCalledWith({ left: 200 });
    expect(wrapUp.fields().fieldSpotFlag).toBeFalsy();
    fireEvent.click(screen.getByRole('button', { name: 'Other · office review' }));
    expect(screen.getByText(/work outside the list/)).toBeTruthy();
    expect(screen.queryByText('Yard area to review')).toBeNull();
    fireEvent.change(screen.getByLabelText('Send an estimate office note'), { target: { value: 'Review front beds' } });
    expect(wrapUp.fields().fieldSpotFlag).toMatchObject({ serviceKey: 'other', note: 'Review front beds' });
  });

  test('hides owned services, asks grass note only when missing, uploads optional photo, and shows zero prices', async () => {
    setRole('admin');
    const request = makeRequest();
    render(<Harness request={request} fieldFindingContext={{ ownedServiceKeys: ['pest_control'], hasGrassType: false }} />);

    expect(screen.getByRole('region', { name: 'Send an estimate' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/\$/);

    expect(screen.queryByRole('button', { name: 'Pest Control' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Lawn Care' }));
    fireEvent.click(screen.getByRole('button', { name: 'St. Augustine' }));
    fireEvent.click(screen.getByRole('button', { name: 'Thin or brown lawn areas' }));
    fireEvent.change(screen.getByLabelText('Send an estimate office note'), { target: { value: 'Front curb area' } });

    const input = screen.getByLabelText('Yard finding photo');
    const file = new File(['jpg-bytes'], 'yard.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByAltText('Yard finding preview')).toBeTruthy());

    expect(request).toHaveBeenCalledWith(
      '/admin/dispatch/svc-10/field-finding-photo',
      expect.objectContaining({ method: 'POST', body: expect.any(FormData) }),
    );
    expect(wrapUp.fields().fieldSpotFlag).toEqual({
      serviceKey: 'lawn_care',
      observationKey: 'thin_brown_turf',
      grassType: 'st_augustine',
      photoId: PHOTO_ID,
      note: 'Front curb area',
    });
    expect(document.body.textContent).not.toMatch(/\$/);
  });

  test('hides grass note when hasGrassType is true, keeps termite preset neutral, and warns softly on failed upload', async () => {
    setRole('admin');
    const request = makeRequest(async () => { throw new Error('offline'); });
    render(<Harness request={request} fieldFindingContext={{ ownedServiceKeys: [], hasGrassType: true }} />);

    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Lawn Care' }));
    expect(screen.queryByText(/Grass type note/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Termite Control' }));
    expect(screen.getByRole('button', { name: 'Exterior area to inspect' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/infestation|diagnosis|active termite/i);

    const input = screen.getByLabelText('Yard finding photo');
    fireEvent.change(input, { target: { files: [new File(['x'], 't.jpg', { type: 'image/jpeg' })] } });
    expect(await screen.findByText(/Photo did not upload/i)).toBeTruthy();
    expect(wrapUp.fields().fieldSpotFlag).toEqual({ serviceKey: 'termite' });
  });

  test('merges late photo upload into newer edits and ignores late upload after Clear', async () => {
    setRole('admin');
    let resolveUpload;
    const uploadMock = vi.fn(() => new Promise((r) => { resolveUpload = r; }));
    render(<Harness request={makeRequest(uploadMock)} />);

    fireEvent.click(screen.getByRole('button', { name: 'Lawn Care' }));
    // Tapping the same chip again unselects it cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Lawn Care' }));
    expect(wrapUp.fields().fieldSpotFlag).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Lawn Care' }));
    fireEvent.change(screen.getByLabelText('Yard finding photo'), {
      target: { files: [new File(['img'], 'lawn.jpg', { type: 'image/jpeg' })] },
    });
    // Edit observation & note while upload is still in flight
    fireEvent.click(screen.getByRole('button', { name: 'Weeds spreading in lawn' }));
    fireEvent.change(screen.getByLabelText('Send an estimate office note'), { target: { value: 'Front left corner' } });

    resolveUpload({ photoId: '22222222-2222-4333-8444-555555555555', photoUrl: 'https://signed.example/lawn.jpg' });
    expect(await screen.findByAltText('Yard finding preview')).toBeTruthy();
    expect(wrapUp.fields().fieldSpotFlag).toMatchObject({
      serviceKey: 'lawn_care',
      observationKey: 'spreading_weeds',
      note: 'Front left corner',
      photoId: '22222222-2222-4333-8444-555555555555',
    });

    // Clear during an in-flight upload cancels late resurrection
    let resolveUpload2;
    uploadMock.mockImplementationOnce(() => new Promise((r) => { resolveUpload2 = r; }));
    fireEvent.change(screen.getByLabelText('Yard finding photo'), {
      target: { files: [new File(['img2'], 'lawn2.jpg', { type: 'image/jpeg' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    resolveUpload2({ photoId: '33333333-2222-4333-8444-555555555555', photoUrl: 'https://signed.example/stale.jpg' });
    await Promise.resolve();
    expect(wrapUp.fields().fieldSpotFlag).toBeUndefined();
  });

  test('auto-expands pre-selected service from Visit Brief initialSpotFlag and clears if already owned', async () => {
    setRole('admin');
    const seededService = { ...SERVICE, initialSpotFlag: { serviceKey: 'lawn_care' } };
    const { rerender } = render(
      <Harness
        request={makeRequest()}
        service={seededService}
        fieldFindingContext={{ ownedServiceKeys: ['pest_control'], hasGrassType: false, barEnabled: true }}
      />,
    );

    // Auto-expanded with Lawn Care selected and photo button visible (zero prices)
    expect(screen.getByRole('button', { name: 'Add yard photo (optional)' })).toBeTruthy();
    expect(wrapUp.fields().fieldSpotFlag).toEqual({ serviceKey: 'lawn_care' });
    expect(document.body.textContent).not.toMatch(/\$/);

    // If customer already owns Lawn Care once context loads, auto-clears the prefill
    rerender(
      <Harness
        request={makeRequest()}
        service={seededService}
        fieldFindingContext={{ ownedServiceKeys: ['pest_control', 'lawn_care'], hasGrassType: true, barEnabled: true }}
      />,
    );
    await waitFor(() => expect(wrapUp.fields().fieldSpotFlag).toBeUndefined());
  });
});

describe('SavedView Review estimate link & FieldFindingPreviewCard', () => {
  test('SavedView shows Review estimate link for admin after commit and omits it for technician', () => {
    setRole('admin');
    const { rerender } = render(
      <SavedView service={{ address: '100 Pine St' }} summary="Done" response={{ fieldSpotFlag: { status: 'created', leadId: 'lead-1', draftCreated: true, estimateId: 'est-99' } }} />,
    );
    const estLink = screen.getByRole('link', { name: 'Review estimate' });
    expect(estLink.getAttribute('href')).toBe('/admin/estimates?editEstimateId=est-99');

    rerender(
      <SavedView service={{ address: '100 Pine St' }} summary="Done" response={{ fieldSpotFlag: { status: 'created', leadId: 'lead-2', draftCreated: false } }} />,
    );
    expect(screen.getByRole('link', { name: 'Review yard lead' }).getAttribute('href')).toBe('/admin/leads?lead=lead-2');

    setRole('technician');
    rerender(
      <SavedView service={{ address: '100 Pine St' }} summary="Done" response={{ fieldSpotFlag: { status: 'created', leadId: 'lead-1', draftCreated: true } }} />,
    );
    expect(screen.queryByRole('link', { name: /Review/i })).toBeNull();
  });

  test('FieldFindingPreviewCard renders signed office preview with explicit internal-only label and hides stale edit finding when not editing', () => {
    const estFinding = {
      serviceKey: 'lawn_care',
      serviceLabel: 'Lawn Care',
      observationLabel: 'Thin or brown lawn areas',
      grassLabel: 'St. Augustine',
      note: 'Back patio edge',
      spottedBy: 'Adam',
      serviceDate: '2026-12-18',
      hasPhoto: true,
      photoUrl: 'https://signed.example/yard.jpg',
    };
    const leadFinding = {
      leadId: 'lead-next',
      serviceKey: 'mosquito',
      serviceLabel: 'Mosquito Control',
      observationLabel: 'Standing water near yard',
    };
    const { rerender } = render(
      <FieldFindingPreviewCard state={{ est: estFinding, lead: leadFinding }} editEstimateId="est-1" leadId="lead-next" />,
    );
    expect(screen.getByRole('region', { name: 'Spotted on site' })).toBeTruthy();
    expect(screen.getByText(/Spotted on site by Adam \(2026-12-18\)/)).toBeTruthy();
    expect(screen.getByText(/Lawn Care · Thin or brown lawn areas · Grass: St\. Augustine/)).toBeTruthy();
    expect(screen.getByText(/Office note: Back patio edge/)).toBeTruthy();
    expect(screen.getByText(/Office preview only — not shown to customer\./)).toBeTruthy();
    expect(screen.getByAltText('Yard finding photo').getAttribute('src')).toBe('https://signed.example/yard.jpg');

    // Once editEstimateId clears (exitEditMode / nextEstimate), stale edit finding disappears and new lead finding shows
    rerender(<FieldFindingPreviewCard state={{ est: estFinding, lead: leadFinding }} editEstimateId={null} leadId="lead-next" />);
    expect(screen.queryByText(/Back patio edge/)).toBeNull();
    expect(screen.getByText(/Mosquito Control · Standing water near yard/)).toBeTruthy();

    // And with neither editEstimateId nor matching leadId, nothing renders
    rerender(<FieldFindingPreviewCard state={{ est: estFinding, lead: leadFinding }} editEstimateId={null} leadId={null} />);
    expect(screen.queryByRole('region', { name: 'Spotted on site' })).toBeNull();
  });
});
