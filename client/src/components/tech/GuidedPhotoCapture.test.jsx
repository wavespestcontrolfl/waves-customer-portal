// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import GuidedPhotoCapture from './GuidedPhotoCapture';
import { stampTroubleAnchorOnPayload } from './LawnTroubleAnchorStrip';
import { isCurbZoomSuspected } from '../../lib/photo-exif';
import { clearGuidedPhotoQueue, flushGuidedPhotoQueue, loadGuidedPhotoState, saveGuidedPhoto } from '../../lib/photo-local-queue';

vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: vi.fn(async () => ({ data: 'data:image/jpeg;base64,AAA', name: 'shot.jpg', capturedAt: '2026-12-08T05:00:00Z' })),
}));
const mockExtractExif = vi.fn(async () => ({ digitalZoom: 1, focalLength35mm: 26 }));
vi.mock('../../lib/photo-exif', async () => {
  const actual = await vi.importActual('../../lib/photo-exif');
  return { ...actual, extractPhotoExif: (...a) => mockExtractExif(...a) };
});

describe('Wave 1 PR 2 — EXIF Zoom Guard, On-Phone Queue, GuidedPhotoCapture & Lawn Anchor', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockExtractExif.mockResolvedValue({ digitalZoom: 1, focalLength35mm: 26 });
  });
  afterEach(() => {
    cleanup();
  });

  it('detects curb digital zoom (>1.5x) and telephoto (>=48mm eq) while passing normal wide/macro shots', () => {
    expect(isCurbZoomSuspected({ digitalZoom: 2.0, focalLength35mm: 26 })).toBe(true);
    expect(isCurbZoomSuspected({ digitalZoom: 1.0, focalLength35mm: 52 })).toBe(true);
    expect(isCurbZoomSuspected({ digitalZoom: 1.0, focalLength35mm: 26 })).toBe(false);
    expect(isCurbZoomSuspected(null)).toBe(false);
  });

  it('throws on storage failure, replaces retakes by slot before cap, and enforces 5-photo cap explicitly', () => {
    saveGuidedPhoto('svc-r', { id: 'a1', slot: 'front', data: 'data:1' });
    saveGuidedPhoto('svc-r', { id: 'a2', slot: 'front', data: 'data:2' });
    expect(loadGuidedPhotoState('svc-r').photos).toHaveLength(1);
    expect(loadGuidedPhotoState('svc-r').photos[0].data).toBe('data:2');

    ['back', 'trouble', 'extra_1', 'extra_2'].forEach((slot, i) => saveGuidedPhoto('svc-r', { id: `id-${i}`, slot, data: `d-${i}` }));
    expect(() => saveGuidedPhoto('svc-r', { id: 'over', slot: 'extra_3', data: 'x' })).toThrow(/Maximum 5/);

    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('QuotaExceededError'); });
    expect(() => saveGuidedPhoto('svc-full', { id: 'p1', slot: 'front', data: 'x' })).toThrow(/storage full/i);
    setSpy.mockRestore();

    clearGuidedPhotoQueue('svc-r');
    expect(loadGuidedPhotoState('svc-r').photos).toEqual([]);
  });

  it('preserves local photos on weak-LTE upload failure and marks uploaded on retry', async () => {
    saveGuidedPhoto('svc-q', { id: 'p1', slot: 'front', data: 'data:image/jpeg;base64,AAA' });
    await flushGuidedPhotoQueue('svc-q', async () => { throw new Error('offline'); });
    expect(loadGuidedPhotoState('svc-q').photos[0].status).toBe('saved_local');
    await flushGuidedPhotoQueue('svc-q', async () => true);
    expect(loadGuidedPhotoState('svc-q').photos[0].status).toBe('uploaded');
  });

  it('does NOT restore queued photos when visit identity (customer/property/operator) changes', () => {
    const idA = { customerId: 'c1', propertyId: 'p1', operatorId: 'tech-1' };
    const idB = { customerId: 'c2', propertyId: 'p2', operatorId: 'tech-1' };
    saveGuidedPhoto('svc-reassigned', { id: 'p1', slot: 'front_beds', data: 'data:image/jpeg;base64,AAA' }, idA);
    expect(loadGuidedPhotoState('svc-reassigned', idA).photos).toHaveLength(1);
    expect(loadGuidedPhotoState('svc-reassigned', idB).photos).toEqual([]);
  });

  it('restores saved photos on mount, hides Add extra when both extra slots are filled, and stamps troubleAreaId on lawn assess payload', async () => {
    saveGuidedPhoto('svc-ts', { id: 'e1', slot: 'whole_palm', data: 'data:image/jpeg;base64,AAA' });
    saveGuidedPhoto('svc-ts', { id: 'e2', slot: 'oldest_fronds', data: 'data:image/jpeg;base64,BBB' });
    const onRestore = vi.fn();
    render(<GuidedPhotoCapture serviceId="svc-ts" mode="tree_shrub" onRestorePhotos={onRestore} />);
    expect(onRestore).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ slot: 'whole_palm' })]));
    expect(screen.queryByRole('button', { name: /Add extra/i })).not.toBeInTheDocument();

    const stampedRes = stampTroubleAnchorOnPayload(JSON.stringify({
      photos: [{ zone: 'front', captureExif: { digitalZoom: 1 } }, { zone: 'trouble', captureExif: { digitalZoom: 2.2 } }],
    }), '77777777-7777-4777-8777-777777777777');
    const stamped = JSON.parse(stampedRes.body);
    expect(stampedRes.curbZoomed).toBe(true);
    expect(stamped.photos[0].captureExif.troubleAreaId).toBeUndefined();
    expect(stamped.photos[1].captureExif.troubleAreaId).toBe('77777777-7777-4777-8777-777777777777');
  });

  it('supports 1-tap skip reasons, flashes prior trouble spot thumbnail, signals parent busy lock, warns on curb zoom, and tags troubleAreaId', async () => {
    const onChange = vi.fn();
    const onBusyChange = vi.fn();
    const onCapturePrepared = vi.fn();
    render(
      <GuidedPhotoCapture
        serviceId="svc-1"
        mode="lawn"
        priorTroubleSpot={{ id: '77777777-7777-4777-8777-777777777777', label: 'Right front corner', photoUrl: 'https://img.example/spot.jpg' }}
        onChange={onChange}
        onBusyChange={onBusyChange}
        onCapturePrepared={onCapturePrepared}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Skip: No back access/i }));
    expect(screen.getByText(/Skipped: No back access/i)).toBeInTheDocument();

    mockExtractExif.mockResolvedValueOnce({ digitalZoom: 2.2, focalLength35mm: 52 });
    fireEvent.click(screen.getByRole('button', { name: /Worst spot \(12-in\)/i }));
    expect(screen.getByText(/Match last visit's spot: Right front corner/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Open camera now/i }));

    const input = screen.getByLabelText(/Capture arrival photo/i);
    fireEvent.change(input, { target: { files: [new File(['x'], 'spot.jpg', { type: 'image/jpeg' })] } });

    await waitFor(() => expect(screen.getByText(/Looks zoomed from the curb/i)).toBeInTheDocument());
    expect(onBusyChange).toHaveBeenNthCalledWith(1, 'trouble', true);
    expect(onBusyChange).toHaveBeenLastCalledWith('trouble', false);
    expect(onCapturePrepared).toHaveBeenCalledWith('trouble', expect.objectContaining({ name: 'shot.jpg' }), expect.objectContaining({ troubleAreaId: '77777777-7777-4777-8777-777777777777' }));
    expect(screen.getByText(/Saved on phone/i)).toBeInTheDocument();
    const saved = loadGuidedPhotoState('svc-1').photos[0];
    expect(saved.troubleAreaId).toBe('77777777-7777-4777-8777-777777777777');
    expect(saved.exif.troubleAreaId).toBe('77777777-7777-4777-8777-777777777777');
  });
});
