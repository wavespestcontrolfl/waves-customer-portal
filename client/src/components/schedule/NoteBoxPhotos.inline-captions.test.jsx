// @vitest-environment jsdom
/**
 * Phase 1B-A Rodent Inspection Photos (owner 2026-12-16):
 * - 10-photo cap in photoCaptionsOf
 * - Inline 2-row captions right under each photo (no Save popup) + preset selection + useModalFocus lightbox
 * - Auto AI photo analysis for staged photos with server-side ifEmpty guard
 * - Batch uploads on completed visits reconcile each uploaded photo via /photos/reconcile
 */
import React, { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import NoteBoxPhotos from './NoteBoxPhotos';
import { TechNoteBoxPhotos, photoCaptionsOf } from '../tech/FastCompleteReport';
import TechServicePhotosModal from '../tech/TechServicePhotosModal';
import useModalFocus from '../../hooks/useModalFocus';

vi.mock('../../utils/imageCompression', () => ({
  shrinkServicePhotoFile: vi.fn(async (file) => file),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PALETTE = { text: '#f4f5f6', muted: '#b4bac4', border: '#3d4450', card: '#181b1f', danger: '#f87171', onDanger: '#111315' };

describe('Phase 1B-A — Inline photo captions, lightbox, 10-photo cap, auto AI & batch reconcile', () => {
  test('photoCaptionsOf accepts up to 10 captions (was 5)', () => {
    const twelve = Array.from({ length: 12 }, (_, i) => ({ caption: `Photo ${i + 1}` }));
    expect(photoCaptionsOf(twelve)).toHaveLength(10);
    expect(photoCaptionsOf(twelve)[9]).toBe('Photo 10');
  });

  test('NoteBoxPhotos inlineCaptions saves on blur, keeps presets clickable, and owns Escape on useModalFocus stack', () => {
    const onCaption = vi.fn();
    const parentEscape = vi.fn();
    function ParentModal() {
      const ref = useModalFocus(true, parentEscape);
      return (
        <div ref={ref} role="dialog" aria-label="Parent sheet">
          <NoteBoxPhotos
            photos={[{ id: 'p1', url: 'https://img.test/attic-1.jpg', caption: '' }]}
            max={10}
            inlineCaptions
            captionPresets={['AC line foam gnawing', 'Old snap traps along truss']}
            disabled={false}
            palette={PALETTE}
            onAdd={() => {}}
            onRemove={() => {}}
            onCaption={onCaption}
            summary=""
          />
        </div>
      );
    }

    render(<ParentModal />);
    expect(screen.queryByRole('button', { name: 'Save description' })).toBeNull();
    const input = screen.getByLabelText('Description for photo 1');
    fireEvent.focus(input);
    const chip = screen.getByRole('button', { name: 'AC line foam gnawing' });
    fireEvent.mouseDown(chip);
    fireEvent.click(chip);
    expect(onCaption).toHaveBeenCalledWith(0, 'AC line foam gnawing');

    fireEvent.change(input, { target: { value: 'Chewed AC foam insulation above air handler' } });
    fireEvent.blur(input);
    expect(onCaption).toHaveBeenCalledWith(0, 'Chewed AC foam insulation above air handler');

    fireEvent.click(screen.getByRole('button', { name: 'Zoom photo 1' }));
    expect(screen.getByRole('dialog', { name: 'Photo 1 preview' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Photo 1 preview' })).toBeNull();
    expect(parentEscape).not.toHaveBeenCalled();
  });

  test('TechNoteBoxPhotos describes blank staged photos on Describe with AI tap (no silent auto-call) and respects server skipped manual caption', async () => {
    const patches = [];
    const request = vi.fn(async (path, opts) => {
      if (path.endsWith('/photo-analysis/draft')) {
        return {
          photoSummary: 'Two attic photos documenting foam damage and duct spotting.',
          captions: ['Chewed AC line insulation', 'Late AI caption'],
          photoIds: ['p1', 'p3'],
        };
      }
      if (opts?.method === 'PATCH') {
        const body = JSON.parse(opts.body);
        patches.push({ path, body });
        if (path.endsWith('/p3')) {
          return { photo: { caption: 'Manual caption saved mid-flight' }, skipped: true };
        }
        return { photo: { caption: body.caption } };
      }
      return {};
    });

    function Harness() {
      const [photos, setPhotos] = useState([
        { id: 'p1', url: 'https://img.test/1.jpg', caption: '' },
        { id: 'p2', url: 'https://img.test/2.jpg', caption: 'Six older snap traps along truss' },
        { id: 'p3', url: 'https://img.test/3.jpg', caption: '' },
      ]);
      return (
        <TechNoteBoxPhotos
          serviceId="svc-ri"
          request={request}
          photos={photos}
          disabled={false}
          readFailed={false}
          inlineCaptions
          onAdd={() => {}}
          onUpdate={setPhotos}
          onChanged={() => {}}
          onRetry={() => {}}
          onHold={() => {}}
        />
      );
    }

    render(<Harness />);
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Describe with AI' }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[0]).toEqual({
      path: '/tech/services/svc-ri/photos/p1',
      body: { caption: 'Chewed AC line insulation', ifEmpty: true },
    });
    expect(patches[1]).toEqual({
      path: '/tech/services/svc-ri/photos/p3',
      body: { caption: 'Late AI caption', ifEmpty: true },
    });
    expect(screen.getByDisplayValue('Chewed AC line insulation')).toBeTruthy();
    expect(screen.getByDisplayValue('Six older snap traps along truss')).toBeTruthy();
    expect(screen.getByDisplayValue('Manual caption saved mid-flight')).toBeTruthy();
  });

  test('NoteBoxPhotos keeps inline draft dirty and holds editing state when a caption save fails', async () => {
    const onEditingChange = vi.fn();
    const onCaption = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(
      <NoteBoxPhotos
        photos={[{ id: 'p1', url: 'https://img.test/attic-1.jpg', caption: '' }]}
        max={10}
        inlineCaptions
        disabled={false}
        palette={PALETTE}
        onAdd={() => {}}
        onRemove={() => {}}
        onCaption={onCaption}
        onEditingChange={onEditingChange}
        summary=""
      />,
    );
    const input = screen.getByLabelText('Description for photo 1');
    fireEvent.change(input, { target: { value: 'Unsaved wording' } });
    fireEvent.blur(input);
    await waitFor(() => expect(onCaption).toHaveBeenCalledTimes(1));
    expect(onEditingChange).toHaveBeenLastCalledWith(true);

    fireEvent.blur(input);
    await waitFor(() => expect(onCaption).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onEditingChange).toHaveBeenLastCalledWith(false));
  });

  test('TechNoteBoxPhotos inline caption blur keeps other photo textareas enabled while one photo PATCH is in flight', async () => {
    let resolvePatch;
    const request = vi.fn(() => new Promise((resolve) => { resolvePatch = resolve; }));
    const onHold = vi.fn();
    function Harness() {
      const [photos, setPhotos] = useState([
        { id: 'p1', url: 'https://img.test/1.jpg', caption: '' },
        { id: 'p2', url: 'https://img.test/2.jpg', caption: '' },
      ]);
      return (
        <TechNoteBoxPhotos
          serviceId="svc-ri"
          request={request}
          photos={photos}
          disabled={false}
          readFailed={false}
          inlineCaptions
          onAdd={() => {}}
          onUpdate={setPhotos}
          onChanged={() => {}}
          onRetry={() => {}}
          onHold={onHold}
        />
      );
    }
    render(<Harness />);
    const input1 = screen.getByLabelText('Description for photo 1');
    const input2 = screen.getByLabelText('Description for photo 2');
    fireEvent.change(input1, { target: { value: 'Rub mark at soffit' } });
    fireEvent.blur(input1);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(input1.disabled).toBe(true);
    expect(input2.disabled).toBe(false);
    expect(onHold).toHaveBeenLastCalledWith('Saving the photo change…');

    resolvePatch({ photo: { caption: 'Rub mark at soffit' } });
    await waitFor(() => expect(input1.disabled).toBe(false));
    await waitFor(() => expect(onHold).toHaveBeenLastCalledWith('')); // can land just after the field unlocks
  });

  test('TechServicePhotosModal uploads staged batches on open visits and blocks multi-select on completed visits', async () => {
    const openVisit = { customerId: 'c1', propertyId: 'p1', technicianId: 't1', scheduledDate: '2026-12-15', revision: 'rev-1', status: 'on_site' };
    let uploadIdx = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      const path = String(url);
      if (path.endsWith('/photo-marks')) return { ok: false, status: 404, json: async () => ({}) };
      if (path.endsWith('/photos') && (!opts?.method || opts.method === 'GET')) {
        return { ok: true, status: 200, json: async () => ({ photos: [], visit: openVisit }) };
      }
      if (path.endsWith('/photos') && opts?.method === 'POST') {
        uploadIdx += 1;
        return {
          ok: true,
          status: 201,
          json: async () => ({ photo: { id: `up-${uploadIdx}`, staged: true }, reconcileRequired: false, visit: openVisit }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    render(
      <TechServicePhotosModal serviceId="svc-101" customerName="Customer #101" darkSurface defaultPhotoType="issue" onClose={() => {}} />,
    );
    await waitFor(() => expect(document.querySelector('input[type="file"]')).toBeTruthy());
    const input = document.querySelector('input[type="file"]');
    expect(input.multiple).toBe(true);
    const f1 = new File(['a'], 'attic-1.jpg', { type: 'image/jpeg' });
    const f2 = new File(['b'], 'attic-2.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [f1, f2] } });

    await waitFor(() => expect(uploadIdx).toBe(2));
    expect(screen.getByText('2 photos uploaded')).toBeTruthy();
  });

  test('NoteBoxPhotos inlineCaptions preserves a dirty in-progress draft when background AI caption arrives', () => {
    const onCaption = vi.fn();
    const props = {
      max: 10,
      inlineCaptions: true,
      disabled: false,
      palette: PALETTE,
      onAdd: () => {},
      onRemove: () => {},
      onCaption,
      summary: '',
    };
    const { rerender } = render(
      <NoteBoxPhotos {...props} photos={[{ id: 'p1', url: 'https://img.test/attic-1.jpg', caption: '' }]} />,
    );
    const input = screen.getByLabelText('Description for photo 1');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Six old traps by truss' } });

    rerender(
      <NoteBoxPhotos {...props} photos={[{ id: 'p1', url: 'https://img.test/attic-1.jpg', caption: 'Background AI caption' }]} />,
    );
    expect(input.value).toBe('Six old traps by truss');
    fireEvent.blur(input);
    expect(onCaption).toHaveBeenCalledWith(0, 'Six old traps by truss');
  });

  test('TechServicePhotosModal stops mid-batch on upload failure, retains failed photo for retry, and reports unprocessed files', async () => {
    const openVisit = { customerId: 'c1', propertyId: 'p1', technicianId: 't1', scheduledDate: '2026-12-15', revision: 'rev-1', status: 'on_site' };
    let postPhotoCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      const path = String(url);
      if (path.endsWith('/photo-marks')) return { ok: false, status: 404, json: async () => ({}) };
      if (path.endsWith('/photos') && (!opts?.method || opts.method === 'GET')) {
        return { ok: true, status: 200, json: async () => ({ photos: [], visit: openVisit }) };
      }
      if (path.endsWith('/photos') && opts?.method === 'POST') {
        postPhotoCount += 1;
        if (postPhotoCount === 2) {
          return { ok: false, status: 503, json: async () => ({ error: 'Storage busy' }) };
        }
        return {
          ok: true,
          status: 201,
          json: async () => ({ photo: { id: `up-${postPhotoCount}`, staged: true }, reconcileRequired: false, visit: openVisit }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    render(
      <TechServicePhotosModal serviceId="svc-102" customerName="Customer #101" darkSurface defaultPhotoType="issue" onClose={() => {}} />,
    );
    await waitFor(() => expect(document.querySelector('input[type="file"]')).toBeTruthy());
    const input = document.querySelector('input[type="file"]');
    fireEvent.change(input, {
      target: {
        files: [
          new File(['a'], 'attic-1.jpg', { type: 'image/jpeg' }),
          new File(['b'], 'attic-2.jpg', { type: 'image/jpeg' }),
          new File(['c'], 'attic-3.jpg', { type: 'image/jpeg' }),
        ],
      },
    });

    const retryBtn = await screen.findByRole('button', { name: 'Retry' });
    expect(postPhotoCount).toBe(2);
    expect(screen.getByText(/1 photo uploaded · 1 remaining not started/)).toBeTruthy();

    fireEvent.click(retryBtn);
    await waitFor(() => expect(postPhotoCount).toBe(3));
  });

  test('TechServicePhotosModal enforces single-photo upload on completed visits so reconciliation never deadlocks', async () => {
    const completedVisit = { customerId: 'c1', propertyId: 'p1', technicianId: 't1', scheduledDate: '2026-12-15', revision: 'rev-1', status: 'completed' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      const path = String(url);
      if (path.endsWith('/photo-marks')) return { ok: false, status: 404, json: async () => ({}) };
      if (path.endsWith('/photos') && (!opts?.method || opts.method === 'GET')) {
        return { ok: true, status: 200, json: async () => ({ photos: [], visit: completedVisit }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    render(
      <TechServicePhotosModal serviceId="svc-103" customerName="Customer #101" onClose={() => {}} />,
    );
    await waitFor(() => expect(document.querySelector('input[type="file"]')).toBeTruthy());
    const input = document.querySelector('input[type="file"]');
    expect(input.multiple).toBe(false);
    fireEvent.change(input, {
      target: {
        files: [
          new File(['a'], 'attic-1.jpg', { type: 'image/jpeg' }),
          new File(['b'], 'attic-2.jpg', { type: 'image/jpeg' }),
        ],
      },
    });
    expect(await screen.findByText(/Completed visits upload one photo at a time/)).toBeTruthy();
  });
});
