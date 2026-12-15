// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import LawnPreSprayPhotoCard from './LawnPreSprayPhotoCard';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LAWN_SVC = {
  id: 'svc-lawn-9',
  customerId: 'cust-9',
  serviceType: 'Lawn Care Treatment',
};

describe('LawnPreSprayPhotoCard', () => {
  it('stays collapsed by default, uploads arrival photos with preSpray=true, and renders the AI photo brief', async () => {
    class FixtureFileReader {
      readAsDataURL() {
        this.result = 'data:image/jpeg;base64,cGhvdG8=';
        this.onload({ target: { result: this.result } });
      }
    }
    class FixtureImage {
      set src(_v) {
        this.width = 800;
        this.height = 600;
        this.onload();
      }
    }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);

    const request = vi.fn(async () => ({
      success: true,
      aiAvailable: true,
      assessment: { id: 'la-pre-1' },
      photoIds: [],
      preSprayPhotoBrief: {
        assessmentId: 'la-pre-1',
        status: 'complete',
        model: 'gemini-4-neon',
        fallbackUsed: false,
        photoCount: 1,
        needsCloseup: false,
        summary: 'Close-up shows Gray Leaf Spot lesions and frayed mower tips.',
        findings: [{ name: 'Gray leaf spot', label: 'Gray leaf spot', confidence: 'moderate', severity: 'moderate', confirmationStep: 'Check blade lesions on new growth' }],
        signals: [{ code: 'fungal', severity: 'warn', label: 'Fungal activity (moderate)', evidence: 'Oval tan lesions with dark margins' }],
        handChecks: ['Check blade lesions on new growth before mixing fungicide'],
      },
    }));
    const onBusyChange = vi.fn();

    render(<LawnPreSprayPhotoCard service={LAWN_SVC} request={request} onBusyChange={onBusyChange} />);

    // Collapsed to one quiet button until tapped; zero fetches on mount.
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-open'));
    expect(screen.getByTestId('lawn-prespray-photo-uploader')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Problem spot' }));
    fireEvent.change(screen.getByLabelText('Add arrival lawn photos'), {
      target: { files: [new File(['x'], 'spot.jpg', { type: 'image/jpeg' })] },
    });

    await waitFor(() => expect(screen.getByTestId('lawn-prespray-photo-submit').disabled).toBe(false));
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-submit'));

    const brief = await screen.findByTestId('lawn-prespray-photo-brief');
    expect(brief.textContent).toContain('Saved for closeout');
    expect(brief.textContent).toContain('gemini-4-neon');
    expect(screen.getByTestId('lawn-prespray-signal-fungal').textContent).toContain('Fungal activity (moderate)');
    expect(screen.getByTestId('lawn-prespray-hand-checks').textContent).toContain('Check blade lesions on new growth');

    expect(request).toHaveBeenCalledTimes(1);
    const [url, opts] = request.mock.calls[0];
    expect(url).toBe('/admin/lawn-assessment/assess');
    const body = JSON.parse(opts.body);
    expect(body).toMatchObject({ customerId: 'cust-9', serviceId: 'svc-lawn-9', preSpray: true });
    expect(body.photos).toHaveLength(1);
    expect(body.photos[0].zone).toBe('trouble');
    expect(onBusyChange).toHaveBeenCalledWith(true);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it('renders a pre-loaded initialBrief without fetching, shows fallback label and close-up hint, and keeps all text >= 14px', () => {
    render(
      <LawnPreSprayPhotoCard
        service={LAWN_SVC}
        request={vi.fn()}
        initialBrief={{
          assessmentId: 'la-pre-2',
          status: 'complete',
          model: 'gemini-3.8-flash',
          fallbackUsed: true,
          photoCount: 1,
          needsCloseup: true,
          summary: 'Wide front view only.',
          findings: [],
          signals: [{ code: 'overwatering', severity: 'warn', label: 'Excess moisture / reclaimed clue', evidence: 'Purple valve box lid visible' }],
          handChecks: ['Take a 1-2 ft blade close-up before mixing curative spray'],
        }}
      />,
    );
    const brief = screen.getByTestId('lawn-prespray-photo-brief');
    expect(brief.textContent).toContain('gemini-3.8-flash fallback');
    expect(screen.getByTestId('lawn-prespray-photo-closeup-hint')).toBeTruthy();
    expect(screen.getByTestId('lawn-prespray-signal-overwatering').textContent).toContain('Purple valve box lid');

    // Retake opens uploader, Cancel returns to existing brief cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Retake photos' }));
    expect(screen.getByTestId('lawn-prespray-photo-uploader')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('lawn-prespray-photo-brief')).toBeTruthy();

    const sizes = Array.from(document.querySelectorAll('[style]'))
      .filter((el) => el.style.fontSize)
      .map((el) => parseFloat(el.style.fontSize));
    expect(sizes.every((s) => s >= 14)).toBe(true);
  });

  it('uses only valid assessment zones (front, close_up, trouble) and renders an explicit unavailable state when AI fails', async () => {
    class FixtureFileReader {
      readAsDataURL() {
        this.result = 'data:image/jpeg;base64,cGhvdG8=';
        this.onload({ target: { result: this.result } });
      }
    }
    class FixtureImage {
      set src(_v) {
        this.width = 800;
        this.height = 600;
        this.onload();
      }
    }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);

    const request = vi.fn(async () => ({
      success: true,
      aiAvailable: false,
      assessment: { id: 'la-unavail-1' },
      visitAssessment: { status: 'unavailable', observations: '' },
      photoIds: [],
    }));
    render(<LawnPreSprayPhotoCard service={LAWN_SVC} request={request} />);
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-open'));
    expect(screen.queryByRole('button', { name: 'Back or side' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close-up' }));
    fireEvent.change(screen.getByLabelText('Add arrival lawn photos'), {
      target: { files: [new File(['x'], 'blade.jpg', { type: 'image/jpeg' })] },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close-up ✓' }).disabled).toBe(true));
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-submit'));

    const unavail = await screen.findByTestId('lawn-prespray-photo-unavailable');
    expect(unavail.textContent).toContain('Photo AI unavailable');
    expect(unavail.textContent).toContain('Photos saved for closeout');
    expect(screen.queryByTestId('lawn-prespray-photo-brief')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry photo check' })).toBeTruthy();

    const body = JSON.parse(request.mock.calls[0][1].body);
    expect(body.photos[0].zone).toBe('close_up');
  });

  it('derives findings, signals, hand checks, and close-up hints from real visitAssessment responses when preSprayPhotoBrief is absent', async () => {
    class FixtureFileReader {
      readAsDataURL() {
        this.result = 'data:image/jpeg;base64,cGhvdG8=';
        this.onload({ target: { result: this.result } });
      }
    }
    class FixtureImage {
      set src(_v) {
        this.width = 800;
        this.height = 600;
        this.onload();
      }
    }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);

    const request = vi.fn(async () => ({
      success: true,
      aiAvailable: true,
      assessment: { id: 'la-va-1' },
      visitAssessment: {
        status: 'complete',
        model: 'gemini-4-neon',
        fallbackUsed: false,
        observations: 'Wide view shows irregular thinning along the sunny edge.',
        photoQuality: [{ photo: 1, quality: 'adequate', issue: 'Wide shot only — no close-up' }],
        findings: [{ name: 'Patch-pattern thinning', confidence: 'low', confirmation_step: 'Tug blades at the patch edge for sheath rot' }],
        severities: {
          overwatering_signal: { level: 'yes', evidence: 'Active daytime sprinklers running' },
          fungal_activity: { level: 'minor', evidence: 'Circular thinning near edge' },
        },
      },
      photoIds: [],
    }));
    render(<LawnPreSprayPhotoCard service={LAWN_SVC} request={request} />);
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-open'));
    fireEvent.click(screen.getByRole('button', { name: 'Front' }));
    fireEvent.change(screen.getByLabelText('Add arrival lawn photos'), {
      target: { files: [new File(['x'], 'front.jpg', { type: 'image/jpeg' })] },
    });
    await waitFor(() => expect(screen.getByTestId('lawn-prespray-photo-submit').disabled).toBe(false));
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-submit'));

    const brief = await screen.findByTestId('lawn-prespray-photo-brief');
    expect(brief.textContent).toContain('gemini-4-neon');
    expect(brief.textContent).toContain('Patch-pattern thinning (low)');
    expect(screen.getByTestId('lawn-prespray-photo-closeup-hint')).toBeTruthy();
    expect(screen.getByTestId('lawn-prespray-signal-overwatering_signal').textContent).toContain('Active daytime sprinklers running');
    expect(screen.getByTestId('lawn-prespray-hand-checks').textContent).toContain('Tug blades at the patch edge');
  });

  it('recognizes a successful legacy /assess response when GATE_LAWN_VISIT_ASSESSMENT is off', async () => {
    class FixtureFileReader {
      readAsDataURL() {
        this.result = 'data:image/jpeg;base64,cGhvdG8=';
        this.onload({ target: { result: this.result } });
      }
    }
    class FixtureImage {
      set src(_v) {
        this.width = 800;
        this.height = 600;
        this.onload();
      }
    }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);

    const request = vi.fn(async () => ({
      success: true,
      assessment: { id: 'la-legacy-1', observations: 'Even green St. Augustine stand with minimal weeds.' },
      photoIds: [],
    }));
    render(<LawnPreSprayPhotoCard service={LAWN_SVC} request={request} />);
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-open'));
    fireEvent.click(screen.getByRole('button', { name: 'Front' }));
    fireEvent.change(screen.getByLabelText('Add arrival lawn photos'), {
      target: { files: [new File(['x'], 'front.jpg', { type: 'image/jpeg' })] },
    });
    await waitFor(() => expect(screen.getByTestId('lawn-prespray-photo-submit').disabled).toBe(false));
    fireEvent.click(screen.getByTestId('lawn-prespray-photo-submit'));

    const brief = await screen.findByTestId('lawn-prespray-photo-brief');
    expect(brief.textContent).toContain('Even green St. Augustine stand');
    expect(screen.queryByTestId('lawn-prespray-photo-unavailable')).toBeNull();
  });
});
