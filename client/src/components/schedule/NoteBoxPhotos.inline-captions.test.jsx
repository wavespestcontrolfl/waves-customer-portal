// @vitest-environment jsdom
/**
 * Phase 1B-A Rodent Inspection Photos (owner 2026-12-16):
 * - 10-photo cap in photoCaptionsOf
 * - Inline 2-row captions right under each photo (no Save popup) + tap-to-zoom lightbox
 * - Auto AI photo analysis for staged photos without overwriting manual captions
 */
import React, { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import NoteBoxPhotos from './NoteBoxPhotos';
import { TechNoteBoxPhotos, photoCaptionsOf } from '../tech/FastCompleteReport';

afterEach(cleanup);

const PALETTE = { text: '#f4f5f6', muted: '#b4bac4', border: '#3d4450', card: '#181b1f', danger: '#f87171', onDanger: '#111315' };

describe('Phase 1B-A — Inline photo captions, lightbox, 10-photo cap & auto AI', () => {
  test('photoCaptionsOf accepts up to 10 captions (was 5)', () => {
    const twelve = Array.from({ length: 12 }, (_, i) => ({ caption: `Photo ${i + 1}` }));
    expect(photoCaptionsOf(twelve)).toHaveLength(10);
    expect(photoCaptionsOf(twelve)[9]).toBe('Photo 10');
  });

  test('NoteBoxPhotos inlineCaptions saves on blur without a Save popup and zooms on thumbnail tap', () => {
    const onCaption = vi.fn();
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
        summary=""
      />,
    );
    expect(screen.queryByRole('button', { name: 'Save description' })).toBeNull();
    const input = screen.getByLabelText('Description for photo 1');
    fireEvent.change(input, { target: { value: 'Chewed AC foam insulation above air handler' } });
    fireEvent.blur(input);
    expect(onCaption).toHaveBeenCalledWith(0, 'Chewed AC foam insulation above air handler');

    fireEvent.click(screen.getByRole('button', { name: 'Zoom photo 1' }));
    expect(screen.getByRole('dialog', { name: 'Photo 1 preview' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close photo preview' }));
    expect(screen.queryByRole('dialog', { name: 'Photo 1 preview' })).toBeNull();
  });

  test('TechNoteBoxPhotos auto-describes uncaptioned staged photos without clobbering manual captions', async () => {
    const patches = [];
    const request = vi.fn(async (path, opts) => {
      if (path.endsWith('/photo-analysis/draft')) {
        return {
          photoSummary: 'Two attic photos documenting foam damage and duct spotting.',
          captions: ['Chewed AC line insulation', 'Manual caption should stay'],
          photoIds: ['p1'],
        };
      }
      if (opts?.method === 'PATCH') {
        patches.push({ path, body: JSON.parse(opts.body) });
        return { photo: { caption: JSON.parse(opts.body).caption } };
      }
      return {};
    });

    function Harness() {
      const [photos, setPhotos] = useState([
        { id: 'p1', url: 'https://img.test/1.jpg', caption: '' },
        { id: 'p2', url: 'https://img.test/2.jpg', caption: 'Six older snap traps along truss' },
      ]);
      return (
        <TechNoteBoxPhotos
          serviceId="svc-ri"
          request={request}
          photos={photos}
          disabled={false}
          readFailed={false}
          autoDescribe
          onAdd={() => {}}
          onUpdate={setPhotos}
          onChanged={() => {}}
          onRetry={() => {}}
          onHold={() => {}}
        />
      );
    }

    render(<Harness />);
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      path: '/tech/services/svc-ri/photos/p1',
      body: { caption: 'Chewed AC line insulation' },
    });
    expect(screen.getByDisplayValue('Chewed AC line insulation')).toBeTruthy();
    expect(screen.getByDisplayValue('Six older snap traps along truss')).toBeTruthy();
  });
});
