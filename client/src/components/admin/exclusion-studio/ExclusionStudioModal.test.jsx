// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import ExclusionStudioModal from './ExclusionStudioModal';
import { AdminPortalShellContext } from '../../tech/fieldPortal';
import ExclusionStudioLauncher, { applyStudioPricingToForm, isStudioSaveCurrent, markStudioDraftsSynced } from './ExclusionStudioLauncher';

const adminFetchMock = vi.fn();
vi.mock('../../../utils/admin-fetch', () => ({
  adminFetch: (...args) => adminFetchMock(...args),
}));

const IMAGERY_RESPONSE = {
  image_url: 'https://www.mymanatee.org/arcgis/rest/services/test.jpg',
  imagery_meta: { label: 'Manatee County 2026 (3-inch)', year: 2026, frame: { groundWidthM: 36, groundHeightM: 36 } },
  starter_footprint: {
    perimeterFt: 164,
    points: [
      { x: 0.25, y: 0.25 }, { x: 0.75, y: 0.25 }, { x: 0.75, y: 0.75 }, { x: 0.25, y: 0.75 }, { x: 0.25, y: 0.25 },
    ],
  },
  reference_links: {
    streetView: 'https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=27.38,-82.45',
    appleLookAround: 'https://maps.apple.com/?ll=27.38,-82.45&t=k',
  },
};

function stubStageRect() {
  const stage = screen.getByTestId('studio-canvas-stage');
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400 });
  return stage;
}

function tapStage(stage, pointerId, clientX, clientY) {
  const down = Object.assign(new Event('pointerdown', { bubbles: true }), { pointerId, clientX, clientY });
  const up = Object.assign(new Event('pointerup', { bubbles: true }), { pointerId, clientX, clientY });
  fireEvent(stage, down);
  fireEvent(stage, up);
}

describe('ExclusionStudioModal & ExclusionStudioLauncher', () => {
  afterEach(() => { cleanup(); });

  beforeEach(() => {
    localStorage.clear();
    adminFetchMock.mockReset();
    adminFetchMock.mockImplementation((path) => {
      if (path === '/admin/exclusion-imagery') return Promise.resolve(IMAGERY_RESPONSE);
      if (path === '/admin/exclusion-imagery/photo') {
        return Promise.resolve({ photoKey: 'service-photos/exclusion-studio/est-1/p-1.jpg', photoUrl: 'https://signed.example/p-1.jpg' });
      }
      return Promise.resolve({});
    });
  });

  it('loads $0 imagery + non-billable starter outline, draws tap-2-endpoints run with tape override, places pin with photo upload, and applies via diff preview', async () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    render(
      <ExclusionStudioModal
        open
        estimateId="est-1"
        address="123 Palm Ave, Sarasota, FL 34236"
        lat={27.38}
        lng={-82.45}
        county="Manatee"
        currentPricingInputs={{ barrelEaveFt: 0, meshSoftLF: 0, standardWireMeshPoints: 0 }}
        quoteEstimate={{ quoteTotal: 1495, estimatedMinutes: 180, materialCostEst: 180 }}
        onApply={onApply}
        onClose={onClose}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('studio-starter-outline')).toBeTruthy());
    expect(screen.getByText(/Manatee County 2026/)).toBeTruthy();
    expect(screen.getByTestId('studio-route-profit-bar').textContent).toContain('$1,495');
    expect(screen.getByRole('link', { name: 'Street View' }).getAttribute('href')).toContain('google.com/maps');
    expect(screen.getByRole('link', { name: 'Look Around' }).getAttribute('href')).toContain('maps.apple.com');

    // Unconfirmed starter outline must NOT bill until explicitly confirmed
    fireEvent.click(screen.getByRole('button', { name: 'Apply to Quote' }));
    expect(screen.getByTestId('studio-apply-preview').textContent).toContain('No billable work items yet');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    // Tap-2-endpoints soft mesh run + tape override
    fireEvent.click(screen.getByRole('button', { name: 'Soft Mesh' }));
    const stage = stubStageRect();
    tapStage(stage, 1, 80, 100);
    tapStage(stage, 1, 280, 100);
    await waitFor(() => expect(screen.getByTestId('studio-run-editor')).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Tape \/ laser override/i), { target: { value: '24.5' } });
    expect(screen.getByTestId('studio-run-editor').textContent).toContain('24.5 ft (Tape / Laser)');

    // Place numbered pin + upload site photo + homeowner caption
    fireEvent.click(screen.getByRole('button', { name: 'Entry Pin' }));
    tapStage(stage, 2, 200, 220);
    await waitFor(() => expect(screen.getByTestId('studio-pin-editor')).toBeTruthy());
    const fileInput = screen.getByTestId('studio-pin-editor').querySelector('input[type="file"]');
    const file = new File(['jpg'], 'gable.jpg', { type: 'image/jpeg' });
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText('Replace Photo')).toBeTruthy());
    expect(adminFetchMock).toHaveBeenCalledWith('/admin/exclusion-imagery/photo', expect.objectContaining({ method: 'POST' }));

    // Apply via explicit diff preview (Soft Mesh 24.5 -> ceiled to 25 LF so parseInt matches server scope guard)
    fireEvent.click(screen.getByRole('button', { name: 'Apply to Quote' }));
    const preview = screen.getByTestId('studio-apply-preview');
    expect(preview.textContent).toContain('Soft Mesh (LF)');
    expect(preview.textContent).toContain('0 → 25');
    expect(preview.textContent).toContain('Standard Entry Points');
    fireEvent.click(preview.querySelectorAll('button')[1]);

    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply.mock.calls[0][0].pricingInputs).toMatchObject({ meshSoftLF: 24.5, standardWireMeshPoints: 1 });
    expect(onApply.mock.calls[0][0].studio.pins[0]).toMatchObject({ photoKey: 'service-photos/exclusion-studio/est-1/p-1.jpg' });
    expect(onClose).toHaveBeenCalled();
  });

  it('launcher opens Studio, toggles hide/clear, launches Driveway Present Mode, and ceils linear mesh for V2 form', async () => {
    const onStudioChange = vi.fn();
    const onApplyForm = vi.fn();
    render(
      <ExclusionStudioLauncher
        form={{ address: '123 Palm Ave, Sarasota, FL', exclRoofStyle: '' }}
        estimate={{ oneTime: { total: 1095 } }}
        estimateId="est-2"
        estimateStatus="sent"
        savedViewUrl="https://portal.wavespestcontrol.com/estimate/tok_abc123"
        lookupMeta={{ address: '123 Palm Ave, Sarasota, FL', roofSpot: { lat: 27.38, lng: -82.45, county: 'Manatee' } }}
        studio={{ runs: [{ id: 'r1', kind: 'barrel_eave', confirmed: true, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.1 }], measuredFeet: 40 }], pins: [] }}
        onStudioChange={onStudioChange}
        onApplyForm={onApplyForm}
      />,
    );

    expect(screen.getByTestId('exclusion-studio-launcher').textContent).toContain('1 run · shown on customer quote');
    fireEvent.click(screen.getByRole('button', { name: 'Hide diagram' }));
    expect(onStudioChange).toHaveBeenCalledWith(expect.objectContaining({ hideOnEstimate: true }));

    fireEvent.click(screen.getByRole('button', { name: 'Present' }));
    expect(screen.getByTestId('driveway-present-modal')).toBeTruthy();

    // Delete asks first: Cancel keeps the drawing.
    fireEvent.click(screen.getByRole('button', { name: 'Delete drawing' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull());
    expect(onStudioChange).not.toHaveBeenCalledWith({ clear: true });
    fireEvent.click(screen.getByRole('button', { name: 'Delete drawing' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'Delete drawing' }));
    await waitFor(() => expect(onStudioChange).toHaveBeenCalledWith({ clear: true }));

    const nextForm = applyStudioPricingToForm({ exclRoofStyle: '' }, { barrelEaveFt: 62.5, meshSoftLF: 14.2, meshConcreteLF: 9.1, standardWireMeshPoints: 3 });
    expect(nextForm).toMatchObject({ exclRoofStyle: 'barrel_tile', exclBarrelEaveFt: '62.5', exclMeshSoftLF: '15', exclMeshConcreteLF: '10', exclStandardWireMesh: '3' });
  });

  it('assigns unique IDs to hydrated pins, suppresses pinch placement, keeps empty offline drafts, leaves uncalibrated runs unpriced, and disables Present Mode on drafts', async () => {
    const onApply = vi.fn();
    const hydratedStudio = {
      address: '500 Oak St, Sarasota, FL',
      pins: [
        { n: 1, x: 0.2, y: 0.2, category: 'standard_point', confirmed: true, label: 'First gap' },
        { n: 2, x: 0.7, y: 0.7, category: 'roof_high_point', confirmed: true, label: 'Second gap' },
      ],
      runs: [],
    };
    const { rerender } = render(
      <ExclusionStudioModal open estimateId="est-hyd" address={hydratedStudio.address} lat={null} lng={null} initialStudio={hydratedStudio} onApply={onApply} onClose={() => {}} />,
    );
    await waitFor(() => expect(screen.getAllByTestId('studio-pin-marker')).toHaveLength(2));
    // Delete only pin #1 — pin #2 MUST survive because hydrated pins get unique client IDs
    fireEvent(screen.getAllByTestId('studio-pin-marker')[0], Object.assign(new Event('pointerdown', { bubbles: true }), { pointerId: 1 }));
    await waitFor(() => expect(screen.getByTestId('studio-pin-editor').textContent).toContain('Pin #1'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getAllByTestId('studio-pin-marker')).toHaveLength(1));

    // Delete final pin -> empty offline draft MUST survive close + reopen (never resurrecting hydrated pins)
    fireEvent(screen.getAllByTestId('studio-pin-marker')[0], Object.assign(new Event('pointerdown', { bubbles: true }), { pointerId: 1 }));
    await waitFor(() => expect(screen.getByTestId('studio-pin-editor')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryAllByTestId('studio-pin-marker')).toHaveLength(0));
    rerender(<ExclusionStudioModal open={false} estimateId="est-hyd" address={hydratedStudio.address} lat={null} lng={null} initialStudio={hydratedStudio} onApply={onApply} onClose={() => {}} />);
    rerender(<ExclusionStudioModal open estimateId="est-hyd" address={hydratedStudio.address} lat={null} lng={null} initialStudio={hydratedStudio} onApply={onApply} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('exclusion-studio-modal')).toBeTruthy());
    expect(screen.queryAllByTestId('studio-pin-marker')).toHaveLength(0);

    // 2-finger pinch on Entry Pin tool must NOT place a pin on finger release
    fireEvent.click(screen.getByRole('button', { name: 'Entry Pin' }));
    const stage = stubStageRect();
    fireEvent(stage, Object.assign(new Event('pointerdown', { bubbles: true }), { pointerId: 10, clientX: 100, clientY: 100 }));
    fireEvent(stage, Object.assign(new Event('pointerdown', { bubbles: true }), { pointerId: 11, clientX: 250, clientY: 250 }));
    fireEvent(stage, Object.assign(new Event('pointerup', { bubbles: true }), { pointerId: 10, clientX: 100, clientY: 100 }));
    fireEvent(stage, Object.assign(new Event('pointerup', { bubbles: true }), { pointerId: 11, clientX: 250, clientY: 250 }));
    expect(screen.queryAllByTestId('studio-pin-marker')).toHaveLength(0);

    // Uncalibrated white-canvas run (no frame) stays 0 ft / unpriced until tape override is entered
    fireEvent.click(screen.getByRole('button', { name: 'Soft Mesh' }));
    tapStage(stage, 12, 80, 120);
    tapStage(stage, 12, 260, 120);
    await waitFor(() => expect(screen.getByTestId('studio-run-editor').textContent).toContain('Enter tape / laser ft to price'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to Quote' }));
    expect(screen.getByTestId('studio-apply-preview').textContent).toContain('No billable work items yet');

    // Draft estimate disables Driveway Present Mode until published
    render(
      <ExclusionStudioLauncher
        form={{ address: '500 Oak St, Sarasota, FL' }}
        estimateId="est-draft"
        estimateStatus="draft"
        savedViewUrl="https://portal.wavespestcontrol.com/estimate/tok_draft"
      />,
    );
    expect(screen.getByRole('button', { name: 'Send quote to present' }).disabled).toBe(true);
  });

  it('splits >29-vertex starter outlines without dropping perimeter and refreshes default pin captions on category change', async () => {
    // 40-vertex circle (center 0.5,0.5, radius 0.3 in 60m x 60m frame => ~370 ft circumference)
    const poly40 = Array.from({ length: 40 }, (_, i) => {
      const a = (i / 40) * Math.PI * 2;
      return { x: Number((0.5 + Math.cos(a) * 0.3).toFixed(4)), y: Number((0.5 + Math.sin(a) * 0.3).toFixed(4)) };
    });
    const fullClosed = [...poly40, poly40[0]];
    let fullMeters = 0;
    for (let i = 1; i < fullClosed.length; i += 1) {
      fullMeters += Math.hypot((fullClosed[i].x - fullClosed[i - 1].x) * 60, (fullClosed[i - 1].y - fullClosed[i].y) * 60);
    }
    const expectedFt = Math.round((fullMeters / 0.3048) * 10) / 10;

    adminFetchMock.mockResolvedValueOnce({
      image_url: 'data:image/jpeg;base64,ZmFrZQ==',
      imagery_meta: { label: 'Sarasota 2025', year: '2025', frame: { groundWidthM: 60, groundHeightM: 60 } },
      starter_footprint: { source: 'Sarasota GIS', perimeterFt: expectedFt, points: [...poly40, poly40[0]] },
      reference_links: { streetView: 'https://maps.google.com', appleLookAround: 'https://maps.apple.com' },
    });

    const onApply = vi.fn();
    render(<ExclusionStudioModal open estimateId="est-r2" address="900 Gulf Blvd" lat={27.3} lng={-82.5} county="Sarasota" onApply={onApply} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Use Outline as Barrel Eave' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Use Outline as Barrel Eave' }));

    // Place a pin -> change category from standard_point to custom_bird_box -> default caption updates
    fireEvent.click(screen.getByRole('button', { name: 'Entry Pin' }));
    const stage = stubStageRect();
    tapStage(stage, 21, 160, 160);
    await waitFor(() => expect(screen.getByTestId('studio-pin-editor')).toBeTruthy());
    const select = screen.getByLabelText('Entry point category');
    const captionInput = screen.getByLabelText('Homeowner caption');
    expect(captionInput.value).toContain('1/4-inch galvanized steel mesh, fastened with screws and washers');

    fireEvent.change(select, { target: { value: 'custom_bird_box' } });
    expect(captionInput.value).toContain('oversized metal bird box');

    // Custom caption typed by staff MUST survive subsequent category changes
    fireEvent.change(captionInput, { target: { value: 'South lanai fascia gap' } });
    fireEvent.change(select, { target: { value: 'tile_high_bird_box' } });
    expect(captionInput.value).toBe('South lanai fascia gap');

    fireEvent.click(screen.getByRole('button', { name: 'Apply to Quote' }));
    const preview = screen.getByTestId('studio-apply-preview');
    fireEvent.click(within(preview).getByRole('button', { name: 'Apply to Quote' }));

    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    const { studio, pricingInputs } = onApply.mock.calls[0][0];
    expect(studio.runs).toHaveLength(2);
    expect(studio.runs.every((r) => r.points.length <= 30)).toBe(true);
    expect(pricingInputs.barrelEaveFt).toBeCloseTo(expectedFt, 0);
    expect(studio.pins[0].label).toBe('South lanai fascia gap');
  });

  it('sits on the page body, outside the scroll area, and keeps the admin look', async () => {
    const { container } = render(
      <AdminPortalShellContext.Provider value="admin-shell-v2">
        <ExclusionStudioModal open estimateId="est-body" address="4120 Palm Breeze Ln" lat={27.38} lng={-82.45} onApply={() => {}} onClose={() => {}} />
      </AdminPortalShellContext.Provider>,
    );
    const modal = await screen.findByTestId('exclusion-studio-modal');
    expect(modal.parentElement).toBe(document.body);
    expect(container.contains(modal)).toBe(false);
    expect(modal.className).toContain('admin-shell-v2');
    // Its own buttons stay out of a phone's lowest 140 px (owner 2026-12-21).
    expect(modal.lastElementChild.className).toContain('max-md:portrait:pb-[140px]');
  });

  it('guards in-flight save freshness, safe-area top headers, pending photo uploads, and unsynced offline persistence until server save', async () => {
    expect(isStudioSaveCurrent({ a: 1 }, JSON.stringify({ a: 1 }), 2, 1)).toBe(false);
    expect(isStudioSaveCurrent({ a: 1 }, JSON.stringify({ a: 1 }), 2, 2)).toBe(true);

    let resolveUpload;
    adminFetchMock.mockResolvedValueOnce(IMAGERY_RESPONSE).mockImplementationOnce(() => new Promise((r) => { resolveUpload = r; }));
    const initialStudio = { address: '101 Beach Rd', runs: [], pins: [{ id: 'p-srv', n: 1, x: 0.2, y: 0.2, category: 'standard_point', confirmed: true, label: 'Server pin' }] };
    const onApply = vi.fn();
    const { rerender } = render(
      <ExclusionStudioModal open estimateId="est-r3" address="101 Beach Rd" lat={27.38} lng={-82.45} initialStudio={initialStudio} onApply={onApply} onClose={() => {}} />,
    );
    await waitFor(() => expect(screen.getAllByTestId('studio-pin-marker')).toHaveLength(1));
    expect(document.querySelector('header').className).toContain('safe-area-inset-top');

    // Place pin #2 and start a slow photo upload -> Apply MUST stay disabled while uploading
    fireEvent.click(screen.getByRole('button', { name: 'Entry Pin' }));
    const stage = stubStageRect();
    tapStage(stage, 31, 280, 280);
    await waitFor(() => expect(screen.getAllByTestId('studio-pin-marker')).toHaveLength(2));
    const fileInput = screen.getByLabelText(/Add Site Photo/i);
    fireEvent.change(fileInput, { target: { files: [new File(['img'], 'proof.jpg', { type: 'image/jpeg' })] } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Uploading photo...' }).disabled).toBe(true));

    // Finish photo upload -> Apply re-enables and preserves photoKey + unsynced offline draft on remount
    resolveUpload({ photoKey: 'exclusion/est-r3/proof.jpg', photoUrl: 'https://s3.example.com/proof.jpg' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply to Quote' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to Quote' }));
    const preview = screen.getByTestId('studio-apply-preview');
    fireEvent.click(within(preview).getByRole('button', { name: 'Apply to Quote' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply.mock.calls[0][0].studio.pins[1].photoKey).toBe('exclusion/est-r3/proof.jpg');

    // Reopen BEFORE server saves -> must restore 2 applied pins, not regress to older 1-pin initialStudio
    adminFetchMock.mockResolvedValueOnce(IMAGERY_RESPONSE);
    rerender(<ExclusionStudioModal open={false} estimateId="est-r3" address="101 Beach Rd" lat={27.38} lng={-82.45} initialStudio={initialStudio} onApply={onApply} onClose={() => {}} />);
    rerender(<ExclusionStudioModal open estimateId="est-r3" address="101 Beach Rd" lat={27.38} lng={-82.45} initialStudio={initialStudio} onApply={onApply} onClose={() => {}} />);
    await waitFor(() => expect(screen.getAllByTestId('studio-pin-marker')).toHaveLength(2));

    // Persisting an older studio version (unapplied offline edits differ) MUST preserve the offline draft
    const appliedStudio = onApply.mock.calls[0][0].studio;
    await markStudioDraftsSynced(false, 'est-r3', '101 Beach Rd', appliedStudio);
    expect(localStorage.getItem('waves_exclusion_studio_v1:est-r3')).toBeTruthy();
    await markStudioDraftsSynced(true, 'est-r3', '101 Beach Rd', initialStudio);
    expect(localStorage.getItem('waves_exclusion_studio_v1:est-r3')).toBeTruthy();
    // Persisting the matching applied studio version clears the offline draft
    await markStudioDraftsSynced(true, 'est-r3', '101 Beach Rd', appliedStudio);
    expect(localStorage.getItem('waves_exclusion_studio_v1:est-r3')).toBeNull();
  });
});

describe('roof picture labels in dark mode', () => {
  it('never uses the ink admin-dark.css turns white, which hid run lengths and pin numbers', async () => {
    adminFetchMock.mockResolvedValue(IMAGERY_RESPONSE);
    const initialStudio = { runs: [{ id: 'r1', kind: 'barrel_eave', confirmed: true, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.1 }], measuredFeet: 40 }], pins: [{ id: 'p1', n: 1, x: 0.2, y: 0.2, category: 'standard_point', confirmed: true, label: 'Gap' }] };
    render(<ExclusionStudioModal open estimateId="est-dark" address="4120 Palm Breeze Ln" lat={27.38} lng={-82.45} initialStudio={initialStudio} onApply={() => {}} onClose={() => {}} />);
    const run = await screen.findByTestId('studio-run-line');
    const inks = [run, screen.getByTestId('studio-pin-marker')].flatMap((g) => [...g.querySelectorAll('[fill]')].map((n) => n.getAttribute('fill').toUpperCase()));
    expect(inks).not.toContain('#18181B');
  });
});
