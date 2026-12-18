// @vitest-environment jsdom
// The lawn photo / analyze / confirm step, shared by the full completion form
// and the lawn Fast Complete sheet. The full form's behavior is pinned by its
// own SchedulePage.lawn* tests; these pin what moving it added: it calls the
// fetcher it is given, and no text is set under 14px.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import LawnAssessmentCompletionBlock from './LawnAssessmentCompletionBlock';
import useModalFocus from '../../hooks/useModalFocus';

afterEach(cleanup);

const mount = (props = {}) => {
  const request = vi.fn(async () => ({ shotListEnabled: true, assessment: null }));
  render(<LawnAssessmentCompletionBlock service={{ id: 'svc-1', customerId: 'cust-1' }} request={request} showGaugeReading {...props} />);
  return request;
};
const sizes = () => Array.from(document.querySelectorAll('[style]')).filter((el) => el.style.fontSize).map((el) => parseFloat(el.style.fontSize));

describe('LawnAssessmentCompletionBlock', () => {
  it('reads an existing assessment through the fetcher it is given', async () => {
    const request = mount();
    await screen.findByLabelText('Add turf photos');
    expect(request).toHaveBeenCalledWith('/admin/lawn-assessment/service/svc-1');
  });

  it('a confirmed assessment offers the report preview on admin hosts only, in a new tab', async () => {
    const confirmedLookup = async () => ({ shotListEnabled: true, assessment: { id: 'la-1', confirmed_by_tech: true, turf_density: 80, weed_suppression: 80, color_health: 80 } });
    render(<LawnAssessmentCompletionBlock service={{ id: 'svc-1', customerId: 'cust-1' }} request={vi.fn(confirmedLookup)} showReportPreview />);
    const link = await screen.findByRole('link', { name: 'Preview report' });
    expect(link.getAttribute('href')).toBe('/admin/report-preview/svc-1');
    expect(link.getAttribute('target')).toBe('_blank');
    cleanup();
    render(<LawnAssessmentCompletionBlock service={{ id: 'svc-1', customerId: 'cust-1' }} request={vi.fn(confirmedLookup)} />);
    await screen.findByText('Assessment confirmed');
    expect(screen.queryByRole('link', { name: 'Preview report' })).toBeNull();
  });

  it('the lawn sheet (compact) shows the last visit\'s four scores and overall score, read-only, from the same lookup', async () => {
    const request = vi.fn(async () => ({ assessment: null, lastVisit: { date: '2026-09-20', overall: 74, scores: { turf_density: 70, weed_suppression: null, color_health: 78, stress_damage: 72 } } }));
    mount({ compact: true, request });
    const card = await screen.findByLabelText('Last visit scores');
    expect(card.textContent).toContain('Sep 20, 2026');
    expect(screen.getByTestId('lawn-last-visit-overall').textContent).toBe('74/100');
    expect(screen.getByTestId('lawn-last-visit-weed_suppression').textContent).toBe('Weed control—');
    expect(card.querySelectorAll('input, button')).toHaveLength(0);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('score scale 2: a blank Condition on a pending row stays blank on reload, never the worst-of-fungus/thatch guess', async () => {
    const lookup = (score_scale) => vi.fn(async () => ({
      assessment: { id: 'la-2', confirmed_by_tech: false, score_scale, turf_density: 82, weed_suppression: 78, color_health: 85, fungus_control: 95, thatch_level: 60, stress_damage: null },
    }));
    render(<LawnAssessmentCompletionBlock service={{ id: 'svc-1', customerId: 'cust-1' }} request={lookup(2)} />);
    expect((await screen.findByLabelText('Condition score')).value).toBe('');
    cleanup();
    // Scale 1 keeps the seed that matches the server's confirm fallback.
    render(<LawnAssessmentCompletionBlock service={{ id: 'svc-1', customerId: 'cust-1' }} request={lookup(null)} />);
    expect((await screen.findByLabelText('Condition score')).value).toBe('60');
  });

  it('score scale 2: Confirm saves tech scores and replaces the Last visit row with the one on its own read\'s scale', async () => {
    class FixtureFileReader { readAsDataURL() { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); } }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);
    const ref = React.createRef();
    const onProgress = vi.fn();
    const request = vi.fn(async (path) => {
      if (path.endsWith('/assess')) {
        return { success: true, scoringMode: 'tech', assessment: { id: 'la-3', score_scale: 2 }, adjustedScores: {}, lastVisit: null };
      }
      if (path.endsWith('/confirm')) {
        return { confirmed: true, assessment: { id: 'la-3', confirmed_by_tech: true, score_scale: 2, turf_density: 80, weed_suppression: 80, color_health: 80, stress_damage: 80 } };
      }
      return { assessment: null, lastVisit: { date: '2026-09-20', overall: 74, scores: { turf_density: 70, weed_suppression: 96, color_health: 78, stress_damage: 60 } } };
    });
    mount({ ref, compact: true, onProgress, request });
    expect(await screen.findByLabelText('Last visit scores')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Add turf photos'), { target: { files: [new File(['x'], 'front.jpg', { type: 'image/jpeg' }), new File(['y'], 'closeup.jpg', { type: 'image/jpeg' })] } });
    await waitFor(() => expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ photos: 2, canConfirm: true })));
    await act(async () => { await ref.current.confirm(); });
    await waitFor(() => expect(request.mock.calls.some(([path, opts]) => path.endsWith('/assess') && JSON.parse(opts.body).scoringMode === 'tech')).toBe(true));
    await waitFor(() => expect(screen.getByLabelText('Last visit scores').textContent).toContain('No earlier visit to compare'));
    expect(screen.queryByTestId('lawn-last-visit-overall')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('shows no last-visit row when the lookup leaves it out (read failed)', async () => {
    mount();
    await screen.findByLabelText('Add turf photos');
    expect(screen.queryByLabelText('Last visit scores')).toBeNull();
  });

  it('sets no text under 14px (portal brand rule), with or without the gauge reading', async () => {
    mount();
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    // The block is styled with classes now: no inline size under 14px, and none of
    // the small type-scale classes (text-11, text-12, text-13) anywhere in it.
    expect(sizes().every((size) => size >= 14)).toBe(true);
    const small = Array.from(document.querySelectorAll('[class]')).filter((el) => /(^|\s)text-(11|12|13)(\s|$)/.test(el.getAttribute('class')));
    expect(small).toEqual([]);
  });

  it('has no green anywhere: the buttons are the standard dark and light ones', async () => {
    mount();
    await screen.findByLabelText('Add turf photos');
    expect(document.body.innerHTML).not.toMatch(/green|emerald|#16A34A|#10B981/i);
    expect(screen.getByRole('button', { name: 'Confirm assessment' }).className).toContain('bg-zinc-900');
  });

  it('uses the 3 quick photo slots and 3-photo cap on both full and compact modes, with 0/3 vs 0 added', async () => {
    mount();
    await screen.findByTestId('lawn-shot-list');
    expect(screen.getAllByRole('listitem').filter((li) => li.getAttribute('data-testid')?.startsWith('lawn-shot-'))).toHaveLength(3);
    expect(screen.getByText('0/3')).toBeTruthy();
    expect(screen.queryByTestId('lawn-shot-list-hint')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Analyze lawn' })).toBeNull();
    cleanup();
    mount({ compact: true });
    await screen.findByTestId('lawn-shot-list');
    expect(screen.getAllByRole('listitem').filter((li) => li.getAttribute('data-testid')?.startsWith('lawn-shot-'))).toHaveLength(3);
    expect(screen.getByText('0 added')).toBeTruthy();
    expect(screen.queryByTestId('lawn-shot-list-hint')).toBeNull();
    // The lawn length box shows in the compact mode too, once the host asks for it.
    expect(screen.getByText('Lawn length')).toBeTruthy();
    // On the lawn sheet it is a row at the end of the photo slot list.
    expect(screen.getByTestId('lawn-shot-list').lastElementChild.getAttribute('data-testid')).toBe('lawn-length-row');
  });

  const fillAllScores = (val = 80) => {
    for (const label of ['Density score', 'Weed control score', 'Color score', 'Condition score']) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: String(val) } });
    }
  };
  const twoTurfFiles = () => [
    new File(['a'], 'front.jpg', { type: 'image/jpeg' }),
    new File(['b'], 'closeup.jpg', { type: 'image/jpeg' }),
  ];

  it('its handle runs confirm only when both Front + Close-up photos and all 4 scores are ready, with previous scores pre-filling steppers (no Quick start bands)', async () => {
    const ref = React.createRef();
    const onProgress = vi.fn();
    const request = vi.fn(async () => ({
      shotListEnabled: true,
      lastVisit: { date: '2026-11-12', overall: 75, scores: { turf_density: 80, weed_suppression: 70, color_health: 75, stress_damage: 75 } },
      lastVisitPhotos: [
        { id: 'lp-1', url: 'https://signed.example/last-front.jpg', zone: 'front', label: 'Front', date: '2026-11-12' },
        { id: 'lp-2', url: 'https://signed.example/last-close.jpg', zone: 'close_up', label: 'Close-up', date: '2026-11-12' },
      ],
      assessment: null,
    }));
    mount({ ref, compact: true, onProgress, request });
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    // Quick start band picker is removed; previous scores pre-fill the 4 steppers with Last: X hints.
    expect(screen.queryByTestId('lawn-score-bands')).toBeNull();
    expect(screen.getByLabelText('Density score').value).toBe('80');
    expect(screen.getByTestId('lawn-prev-score-turf_density').textContent).toBe('Last: 80');
    expect(screen.getByTestId('lawn-side-by-side-front')).toBeTruthy();
    expect(screen.getByTestId('lawn-side-by-side-close_up')).toBeTruthy();
    // +/-5 steppers adjust individually from the previous score.
    fireEvent.click(screen.getByRole('button', { name: 'Lower Weed control score by 5' }));
    expect(screen.getByLabelText('Weed control score').value).toBe('65');
    // 0 photos -> canConfirm stays false until Front + Close-up are added.
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ scoresReady: true, photosReady: false, canConfirm: false, missingPhotoLabel: 'Add Front & Close-up photos' }));
    ref.current.confirm();
    expect(request.mock.calls.map(([path]) => path)).toEqual(['/admin/lawn-assessment/service/svc-1']);
    const open = vi.spyOn(screen.getByLabelText('Add turf photos'), 'click');
    ref.current.openPhotoPicker();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('a photo still being read from the untagged picker holds Confirm until both Front + Close-up reads land', async () => {
    const pending = [];
    class HeldFileReader { readAsDataURL() { pending.push(() => { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); }); } }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    vi.stubGlobal('FileReader', HeldFileReader);
    vi.stubGlobal('Image', FixtureImage);
    const ref = React.createRef();
    const onProgress = vi.fn();
    const request = mount({ ref, compact: true, onProgress });
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    fillAllScores(80);
    const input = screen.getByLabelText('Add turf photos');
    fireEvent.change(input, { target: { files: twoTurfFiles() } });
    await waitFor(() => expect(pending).toHaveLength(1));
    ref.current.confirm();
    expect(request.mock.calls.map(([path]) => path)).toEqual(['/admin/lawn-assessment/service/svc-1']);
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ canConfirm: false }));
    await act(async () => { pending[0](); });
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => { pending[1](); });
    await waitFor(() => expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ photos: 2, photosReady: true, canConfirm: true })));
    vi.unstubAllGlobals();
  });

  it('the customer-label chooser follows each lookup: a service whose lookup omits the flag does not keep it', async () => {
    class FixtureFileReader { readAsDataURL() { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); } }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);
    const request = vi.fn(async (path) => (path.endsWith('/svc-1')
      ? { shotListEnabled: true, labelPickEnabled: true, assessment: null }
      : { shotListEnabled: true, assessment: null }));
    const block = (id) => <LawnAssessmentCompletionBlock service={{ id, customerId: 'cust-1' }} request={request} showGaugeReading />;
    const addSlotted = async () => {
      await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
      fireEvent.change(screen.getByLabelText('Add turf photos'), { target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] } });
      fireEvent.change(await screen.findByLabelText('Slot for photo 1'), { target: { value: 'shade' } });
    };
    const { rerender } = render(block('svc-1'));
    await addSlotted();
    expect(await screen.findByLabelText('Shown to the customer as, photo 1')).toBeTruthy();
    rerender(block('svc-2'));
    await addSlotted();
    expect(screen.queryByLabelText(/Shown to the customer as/)).toBeNull();
    vi.unstubAllGlobals();
  });

  it('quietly archives full-res original files in the background after Confirm without blocking or retrying uploads on /confirm retry', async () => {
    class FixtureFileReader { readAsDataURL() { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); } }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    const bgFetch = vi.fn(async () => ({ ok: false, status: 400, statusText: 'Bad Request', clone: () => ({ json: async () => ({ error: 'ignored' }) }) }));
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);
    vi.stubGlobal('fetch', bgFetch);

    const ref = React.createRef();
    const onProgress = vi.fn();
    let confirmAttempt = 0;
    const request = vi.fn(async (path) => {
      if (path.endsWith('/assess')) {
        return {
          success: true,
          scoringMode: 'tech',
          assessment: { id: 'la-bg', score_scale: 2 },
          adjustedScores: {},
          photoIds: [{ id: 'photo-uuid-1', index: 0 }],
        };
      }
      if (path.endsWith('/confirm')) {
        confirmAttempt += 1;
        if (confirmAttempt === 1) {
          const err = new Error('temporary confirm glitch');
          err.status = 500;
          throw err;
        }
        return { confirmed: true, assessment: { id: 'la-bg', confirmed_by_tech: true, turf_density: 80, weed_suppression: 80, color_health: 80, stress_damage: 80 } };
      }
      return { shotListEnabled: true, assessment: null };
    });

    mount({ ref, compact: true, onProgress, request });
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    fireEvent.change(screen.getByLabelText('Add turf photos'), { target: { files: twoTurfFiles() } });
    fillAllScores(80);
    await waitFor(() => expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ photos: 2, canConfirm: true })));

    await act(async () => { await ref.current.confirm(); });
    await screen.findByText('temporary confirm glitch');
    await waitFor(() => expect(bgFetch).toHaveBeenCalledWith(
      '/api/admin/lawn-assessment/photos/photo-uuid-1/original',
      expect.objectContaining({ method: 'POST', body: expect.any(FormData) }),
    ));
    // Retry Confirm: /assess is NOT re-called because la-bg is already stored.
    await act(async () => { await ref.current.confirm(); });
    await screen.findByText('Assessment confirmed');
    expect(request.mock.calls.filter(([path]) => path.endsWith('/assess'))).toHaveLength(1);
    expect(screen.queryByText('ignored')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('freezes photo controls while Confirm is creating the assessment and uses the new run review after Retake', async () => {
    class FixtureFileReader { readAsDataURL() { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); } }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);

    let releaseAssess;
    const confirmBodies = [];
    const request = vi.fn(async (path, opts) => {
      if (path.endsWith('/service/svc-1')) {
        return {
          shotListEnabled: true,
          assessment: { id: 'la-old', confirmed_by_tech: true, turf_density: 70, weed_suppression: 70, color_health: 70, stress_damage: 70 },
          visitAssessment: { status: 'complete', findings: [{ finding_id: 'old-f1', name: 'Old finding', keep: true }], photoQuality: [] },
        };
      }
      if (path.endsWith('/assess')) {
        await new Promise((resolve) => { releaseAssess = resolve; });
        return {
          success: true,
          scoringMode: 'tech',
          assessment: { id: 'la-new', score_scale: 2 },
          visitAssessment: { status: 'tech_scored', findings: [], photoQuality: [] },
        };
      }
      if (path.endsWith('/confirm')) {
        confirmBodies.push(JSON.parse(opts.body));
        return {
          confirmed: true,
          assessment: { id: 'la-new', confirmed_by_tech: true, turf_density: 80, weed_suppression: 80, color_health: 80, stress_damage: 80 },
          visitAssessment: { status: 'tech_scored', findings: [], photoQuality: [] },
        };
      }
      return {};
    });

    mount({ compact: true, request });
    await screen.findByText('Assessment confirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Retake' }));
    await screen.findByTestId('lawn-shot-list');

    fireEvent.change(screen.getByLabelText('Add turf photos'), { target: { files: twoTurfFiles() } });
    await screen.findByLabelText('Slot for photo 2');
    fillAllScores(80);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm assessment' }));

    await waitFor(() => expect(releaseAssess).toBeTypeOf('function'));
    expect(screen.getByRole('button', { name: 'Add turf photos' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Add photo for Front' }).disabled).toBe(true);
    expect(screen.getAllByRole('button', { name: 'Remove assessment photo' })[0].disabled).toBe(true);
    expect(screen.getByLabelText('Slot for photo 1').disabled).toBe(true);

    await act(async () => { releaseAssess(); });
    await screen.findByText('Assessment confirmed');
    expect(confirmBodies).toHaveLength(1);
    expect(confirmBodies[0].assessmentId).toBe('la-new');
    expect(confirmBodies[0].reviewedFindings).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('shows passive monochrome Visit-1 front lawn reference thumbnail when provided and opens peek modal on tap', async () => {
    const request = vi.fn(async () => ({
      shotListEnabled: true,
      assessment: null,
      baselineFrontPhoto: { url: 'https://signed.example/visit1-front.jpg', date: '2026-08-10' },
    }));
    mount({ compact: true, request });
    const thumbBtn = await screen.findByTestId('lawn-baseline-front-thumb');
    expect(screen.getByTestId('lawn-shot-front').contains(thumbBtn)).toBe(true);
    expect(document.body.innerHTML).not.toMatch(/green|emerald|#16A34A|#10B981/i);

    fireEvent.click(thumbBtn);
    const dialog = screen.getByRole('dialog', { name: 'Visit 1 front lawn reference' });
    expect(dialog.textContent).toContain('Match Visit 1 angle (2026-08-10)');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('registers the Visit-1 peek dialog on the useModalFocus stack so Escape closes only the preview, not the parent sheet', async () => {
    const parentClose = vi.fn();
    const request = vi.fn(async () => ({
      shotListEnabled: true,
      assessment: null,
      baselineFrontPhoto: { url: 'https://signed.example/visit1-front.jpg', date: '2026-08-10' },
    }));
    function SheetHost() {
      const sheetRef = useModalFocus(true, parentClose);
      return (
        <div ref={sheetRef} role="dialog" aria-label="Parent sheet">
          <LawnAssessmentCompletionBlock service={{ id: 'svc-nest' }} compact request={request} />
        </div>
      );
    }
    render(<SheetHost />);
    fireEvent.click(await screen.findByTestId('lawn-baseline-front-thumb'));
    expect(screen.getByRole('dialog', { name: 'Visit 1 front lawn reference' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Visit 1 front lawn reference' })).toBeNull());
    expect(parentClose).not.toHaveBeenCalled();
  });

  it('renders Visit-1 front lawn reference side-by-side with today Front photo', async () => {
    class FixtureFileReader { readAsDataURL() { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); } }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    vi.stubGlobal('FileReader', FixtureFileReader);
    vi.stubGlobal('Image', FixtureImage);
    const request = vi.fn(async () => ({
      shotListEnabled: true,
      assessment: null,
      baselineFrontPhoto: { url: 'https://signed.example/visit1-front.jpg', date: '2026-08-10' },
    }));
    mount({ compact: true, request });
    const thumbBtn = await screen.findByTestId('lawn-baseline-front-thumb');
    expect(thumbBtn.textContent).toContain('Visit 1');
    expect(thumbBtn.querySelector('img')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add photo for Front' }));
    fireEvent.change(screen.getByLabelText('Add turf photos'), { target: { files: [new File(['x'], 'front.jpg', { type: 'image/jpeg' })] } });
    await screen.findByAltText('Today Front');
    expect(screen.getByTestId('lawn-side-by-side-front').textContent).toContain('Today');
    vi.unstubAllGlobals();
  });

  it('renders inline spot-linking buttons inside the Problem spot slot when troubleAnchor has spots', async () => {
    const setActiveId = vi.fn();
    const request = vi.fn(async () => ({ shotListEnabled: true, assessment: null }));
    mount({
      compact: true,
      request,
      troubleAnchor: {
        spots: [{ id: 'ta-1', place: 'front', placeLabel: 'Front', type: 'fungus', typeLabel: 'Fungus' }],
        activeId: 'ta-1',
        setActiveId,
        zoomWarn: 'Step closer to the grass.',
      },
    });
    const troubleSlot = await screen.findByTestId('lawn-shot-trouble');
    expect(troubleSlot.textContent).toContain('Which spot is this photo of?');
    expect(troubleSlot.textContent).toContain('Step closer to the grass.');
    fireEvent.click(screen.getByRole('button', { name: 'New spot' }));
    expect(setActiveId).toHaveBeenCalledWith(null);
  });

  it('preserves spot-anchor controls when shotList is disabled', async () => {
    const setActiveId = vi.fn();
    const request = vi.fn(async () => ({ shotListEnabled: false, assessment: null }));
    mount({
      compact: true,
      request,
      troubleAnchor: {
        spots: [{ id: 'ta-1', place: 'front', placeLabel: 'Front', type: 'fungus', typeLabel: 'Fungus' }],
        activeId: 'ta-1',
        setActiveId,
      },
    });
    const region = await screen.findByRole('region', { name: 'Link problem photo to known spot' });
    expect(region.textContent).toContain('Which spot is this photo of?');
    fireEvent.click(screen.getByRole('button', { name: 'New spot' }));
    expect(setActiveId).toHaveBeenCalledWith(null);
  });

  it('reuses a saved arrival pre-spray photo AI brief on closeout without re-calling /assess', async () => {
    const request = vi.fn(async (path) => {
      if (path.endsWith('/confirm')) {
        return {
          confirmed: true,
          assessment: { id: 'la-pre-9', confirmed_by_tech: true, score_scale: 2, turf_density: 80, weed_suppression: 76, color_health: 82, stress_damage: 74 },
        };
      }
      return {
        shotListEnabled: true,
        assessment: { id: 'la-pre-9', confirmed_by_tech: false, score_scale: 2, turf_density: 80, weed_suppression: 76, color_health: 82, stress_damage: 74 },
        preSprayPhotoBrief: {
          assessmentId: 'la-pre-9',
          status: 'complete',
          model: 'gemini-4-neon',
          fallbackUsed: false,
          photoCount: 2,
          needsCloseup: false,
          summary: 'Gray Leaf Spot visible on close-up blades.',
          findings: [{ name: 'Gray leaf spot', label: 'Gray leaf spot', confidence: 'moderate' }],
          signals: [{ code: 'fungal', severity: 'warn', label: 'Fungal activity (moderate)', evidence: 'Oval tan blade spots' }],
          handChecks: ['Check new leaf blades before mixing fungicide'],
        },
      };
    });
    mount({ compact: true, request });
    const recap = await screen.findByTestId('lawn-prespray-brief-recap');
    expect(recap.textContent).toContain('Arrival photo AI brief');
    expect(recap.textContent).toContain('gemini-4-neon');
    expect(recap.textContent).toContain('Fungal activity (moderate)');
    expect(recap.textContent).toContain('Check new leaf blades before mixing fungicide');
    expect(document.body.innerHTML).not.toMatch(/green|emerald|#16A34A|#10B981/i);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm assessment' }));
    await screen.findByText('Assessment confirmed');
    expect(request.mock.calls.some(([p]) => p.endsWith('/assess'))).toBe(false);
    expect(request.mock.calls.some(([p, o]) => p.endsWith('/confirm') && JSON.parse(o.body).assessmentId === 'la-pre-9')).toBe(true);
  });

  it('derives the closeout arrival recap from persisted visitAssessment when preSprayPhotoBrief is absent', async () => {
    const request = vi.fn(async () => ({
      shotListEnabled: true,
      assessment: { id: 'la-va-9', confirmed_by_tech: false, score_scale: 2, turf_density: 80, weed_suppression: 76, color_health: 82, stress_damage: 74 },
      visitAssessment: {
        status: 'complete',
        model: 'gemini-3.8-flash',
        fallbackUsed: true,
        observations: 'Blades show shredded whitish-tan tips.',
        photoQuality: [{ photo: 1, quality: 'good', issue: '' }],
        findings: [{ name: 'Dull mower blade fraying', confidence: 'moderate', confirmation_step: 'Verify mower blade edge with homeowner' }],
        severities: { mechanical_damage: { level: 'moderate', evidence: 'Frayed whitish-tan leaf tips' } },
      },
    }));
    mount({ compact: true, request });
    const recap = await screen.findByTestId('lawn-prespray-brief-recap');
    expect(recap.textContent).toContain('gemini-3.8-flash fallback');
    expect(recap.textContent).toContain('Mower / mechanical stress (moderate)');
    expect(recap.textContent).toContain('Verify mower blade edge with homeowner');
    expect(document.body.innerHTML).not.toMatch(/green|emerald|#16A34A|#10B981/i);
  });
});

