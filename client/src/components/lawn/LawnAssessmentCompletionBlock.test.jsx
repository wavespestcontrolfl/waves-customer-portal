// @vitest-environment jsdom
// The lawn photo and confirm step, shared by the full completion form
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
    await screen.findByText('Photos confirmed');
    expect(screen.queryByRole('link', { name: 'Preview report' })).toBeNull();
  });

  it('the photo step shows the last visit\'s photo and none of its scores', async () => {
    const request = vi.fn(async () => ({
      assessment: null,
      lastVisit: { date: '2026-09-20', overall: 74, scores: { turf_density: 71, weed_suppression: 73, color_health: 78, stress_damage: 72 } },
      lastVisitPhotos: [{ id: 'p1', url: 'https://photos.test/front.jpg', zone: 'front', label: 'Front', date: '2026-09-20' }],
    }));
    mount({ compact: true, request });
    expect(await screen.findByTestId('lawn-prior-front-thumb')).toBeTruthy();
    expect(screen.queryByLabelText('Last visit scores')).toBeNull();
    expect(document.body.textContent).not.toMatch(/\b7[1-48]\/100/);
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
    expect(screen.getByRole('button', { name: 'Confirm photos' }).className).toContain('bg-zinc-900');
  });

  it('takes the 48px field size on the lawn sheet and keeps the 44px size on the Schedule form', async () => {
    mount({ compact: true });
    await screen.findByTestId('lawn-shot-list');
    expect(screen.getByLabelText('Lawn length in inches').className).toContain('ui-control-touch');
    cleanup();
    mount();
    expect((await screen.findByRole('button', { name: 'Add turf photos' })).className).toContain('ui-control-comfortable');
  });

  it('uses the 3 quick photo slots and 3-photo cap on both full and compact modes, and only the full form has its own add and confirm buttons', async () => {
    mount();
    await screen.findByTestId('lawn-shot-list');
    expect(screen.getAllByRole('listitem').filter((li) => li.getAttribute('data-testid')?.startsWith('lawn-shot-'))).toHaveLength(3);
    expect(screen.getByText('0/3')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add turf photos' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm photos' })).toBeTruthy();
    expect(screen.queryByTestId('lawn-shot-list-hint')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Analyze lawn' })).toBeNull();
    cleanup();
    mount({ compact: true });
    await screen.findByTestId('lawn-shot-list');
    expect(screen.getAllByRole('listitem').filter((li) => li.getAttribute('data-testid')?.startsWith('lawn-shot-'))).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Add turf photos' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm photos' })).toBeNull();
    expect(screen.queryByTestId('lawn-shot-list-hint')).toBeNull();
    // The lawn length box shows in the compact mode too, once the host asks for it.
    expect(screen.getByText('Lawn length (inches)')).toBeTruthy();
    // On the lawn sheet it stands under the row of photo slots, always in sight.
    expect(screen.getByTestId('lawn-shot-list').nextElementSibling.getAttribute('data-testid')).toBe('lawn-length-row');
  });

  it('lawn length keeps its one row on the sheet once the photos are confirmed', async () => {
    const assessment = { id: 'la-1', confirmed_by_tech: true, turf_density: 80, weed_suppression: 80, color_health: 80 };
    mount({ compact: true, request: vi.fn(async () => ({ shotListEnabled: true, assessment })) });
    await screen.findByText('Photos confirmed');
    expect(screen.getByTestId('lawn-length-row').textContent).toBe('Lawn length (inches)');
    expect(screen.getAllByLabelText('Lawn length in inches')).toHaveLength(1);
    expect(screen.queryByText('inches')).toBeNull();
  });

  const twoTurfFiles = () => [
    new File(['a'], 'front.jpg', { type: 'image/jpeg' }),
    new File(['b'], 'closeup.jpg', { type: 'image/jpeg' }),
  ];

  it('its handle runs confirm only when the Front photo is in, beside last visit\'s photos and with no score shown or asked for', async () => {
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
    expect(document.body.textContent).not.toMatch(/\d+\/100|Overall|Density|Weed control|Condition/);
    expect(screen.queryByLabelText(/score/i)).toBeNull();
    expect(screen.getByTestId('lawn-side-by-side-front')).toBeTruthy();
    expect(screen.getByTestId('lawn-side-by-side-close_up')).toBeTruthy();
    // 0 photos -> canConfirm stays false until Front is added.
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ photosReady: false, canConfirm: false, missingPhotoLabel: 'Add Front photo' }));
    ref.current.confirm();
    expect(request.mock.calls.map(([path]) => path)).toEqual(['/admin/lawn-assessment/service/svc-1']);
    const open = vi.spyOn(screen.getByLabelText('Add turf photos'), 'click');
    ref.current.openPhotoPicker();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([[false, ['front']], [true, []]])('beside Video and Photos only a required photo is asked for (one-time lawn: %s)', async (photosOptional, asked) => {
    mount({ compact: true, hasCapture: true, photosOptional });
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    const shown = ['front', 'close_up', 'trouble'].filter((key) => screen.queryByTestId(`lawn-shot-${key}`));
    expect(shown).toEqual(asked);
  });

  it('says a found picture was not taken when photos still being read fill the last places', async () => {
    const pending = [];
    class HeldFileReader { readAsDataURL() { pending.push(() => { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); }); } }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    vi.stubGlobal('FileReader', HeldFileReader);
    vi.stubGlobal('Image', FixtureImage);
    const ref = React.createRef();
    mount({ ref, compact: true });
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    const found = (zone) => ref.current.takePhoto(zone, new File(['x'], `${zone}.jpg`, { type: 'image/jpeg' }));
    let taken;
    await act(async () => { taken = Promise.all(['front', 'close_up', 'problem_area', 'front'].map(found)); });
    for (let i = 0; i < 8; i += 1) await act(async () => { pending.splice(0).forEach((land) => land()); });
    expect((await taken).map(Boolean)).toEqual([true, true, true, false]);
    vi.unstubAllGlobals();
  });

  it('a photo still being read from the untagged picker holds Confirm until every read lands', async () => {
    const pending = [];
    class HeldFileReader { readAsDataURL() { pending.push(() => { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); }); } }
    class FixtureImage { set src(_v) { this.width = 800; this.height = 600; this.onload(); } }
    vi.stubGlobal('FileReader', HeldFileReader);
    vi.stubGlobal('Image', FixtureImage);
    const ref = React.createRef();
    const onProgress = vi.fn();
    const request = mount({ ref, compact: true, onProgress });
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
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
    await waitFor(() => expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ photos: 2, canConfirm: true })));

    await act(async () => { await ref.current.confirm(); });
    await screen.findByText('temporary confirm glitch');
    await waitFor(() => expect(bgFetch).toHaveBeenCalledWith(
      '/api/admin/lawn-assessment/photos/photo-uuid-1/original',
      expect.objectContaining({ method: 'POST', body: expect.any(FormData) }),
    ));
    // Retry Confirm: /assess is NOT re-called because la-bg is already stored.
    await act(async () => { await ref.current.confirm(); });
    await screen.findByText('Photos confirmed');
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

    const ref = React.createRef();
    mount({ ref, compact: true, request });
    await screen.findByText('Photos confirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Retake' }));
    await screen.findByTestId('lawn-shot-list');

    fireEvent.change(screen.getByLabelText('Add turf photos'), { target: { files: twoTurfFiles() } });
    await screen.findByLabelText('Slot for photo 2');
    act(() => ref.current.confirm());

    await waitFor(() => expect(releaseAssess).toBeTypeOf('function'));
    // A slot that holds its photo has no Add button; the photo itself cannot come off either.
    expect(screen.queryByRole('button', { name: 'Add photo for Front' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove Front photo' }).disabled).toBe(true);
    expect(screen.getByLabelText('Slot for photo 1').disabled).toBe(true);

    await act(async () => { releaseAssess(); });
    await screen.findByText('Photos confirmed');
    expect(confirmBodies).toHaveLength(1);
    expect(confirmBodies[0].assessmentId).toBe('la-new');
    expect(confirmBodies[0].reviewedFindings).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('Front asks for the same spot only when there is an earlier front photo to match', async () => {
    const hint = 'Stand where you stood last time. Keep some driveway in view.';
    mount({ compact: true });
    expect((await screen.findByTestId('lawn-shot-front')).textContent).not.toContain(hint);
    cleanup();
    mount({ compact: true, request: vi.fn(async () => ({ shotListEnabled: true, assessment: null, lastVisitPhotos: [
      { id: 'lp-1', url: 'https://signed.example/last-front.jpg', zone: 'front', date: '2026-11-12' },
      { id: 'lp-2', url: 'https://signed.example/last-close.jpg', zone: 'close_up', date: '2026-11-12' },
    ] })) });
    await waitFor(() => expect(screen.getByTestId('lawn-shot-front').textContent).toContain(hint));
    expect(screen.getByTestId('lawn-shot-front').textContent).toContain('Last (Nov 12)');
    expect(screen.getByTestId('lawn-shot-close_up').textContent).not.toContain(hint);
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
    fireEvent.click(screen.getByRole('button', { name: 'Add today Front photo' }));
    fireEvent.change(screen.getByLabelText('Add turf photos'), { target: { files: [new File(['x'], 'front.jpg', { type: 'image/jpeg' })] } });
    await screen.findByAltText('Today Front');
    expect(screen.getByTestId('lawn-side-by-side-front').textContent).toContain('Today');
    vi.unstubAllGlobals();
  });

  // Which known area the problem photo shows (owner 2026-12-26): asked only once there is a photo; a tap on the side, then on the
  // problem when that side has two.
  it.each([true, false])('asks which side the problem photo shows once it is in, and the problem only where a side has two (shot list %s)', async (shotListEnabled) => {
    vi.stubGlobal('FileReader', class { readAsDataURL() { this.result = 'data:image/jpeg;base64,cGhvdG8='; this.onload({ target: { result: this.result } }); } });
    vi.stubGlobal('Image', class { set src(_v) { this.width = 800; this.height = 600; this.onload(); } });
    const picked = [];
    function Host() {
      const [activeId, setActiveId] = React.useState(null);
      const spots = [
        { id: 'fw', place: 'front', placeLabel: 'Front', type: 'weeds', typeLabel: 'Weeds' },
        { id: 'fc', place: 'front', placeLabel: 'Front', type: 'chinch', typeLabel: 'Chinch bugs' },
        { id: 'lw', place: 'left_side', placeLabel: 'Left side', type: 'weeds', typeLabel: 'Weeds' },
      ];
      return <LawnAssessmentCompletionBlock compact service={{ id: 'svc-1', customerId: 'cust-1' }} request={request} troubleAnchor={{ spots, activeId, setActiveId: (id) => { picked.push(id); setActiveId(id); } }} />;
    }
    const request = vi.fn(async () => ({ shotListEnabled, assessment: null }));
    render(<Host />);
    await screen.findByTestId('lawn-shot-trouble');
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    expect(screen.queryByRole('region', { name: 'Link problem photo to known spot' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add photo for Problem spot' }));
    fireEvent.change(screen.getByLabelText('Add turf photos'), { target: { files: [new File(['x'], 'spot.jpg', { type: 'image/jpeg' })] } });
    const region = await screen.findByRole('region', { name: 'Link problem photo to known spot' });
    const names = () => [...region.querySelectorAll('button')].map((b) => b.textContent);
    const tap = (name) => fireEvent.click([...region.querySelectorAll('button')].find((b) => b.textContent === name));
    expect(names()).toEqual(['Front', 'Left']);
    tap('Left');
    expect(picked.at(-1)).toBe('lw');
    tap('Front');
    expect(picked.at(-1)).toBeNull();
    expect(names()).toEqual(['Front', 'Left', 'Weeds', 'Chinch bugs']);
    tap('Chinch bugs');
    expect(picked.at(-1)).toBe('fc');
    // A second tap on the side takes the link off: a new spot.
    tap('Front');
    expect(picked.at(-1)).toBeNull();
    expect(names()).toEqual(['Front', 'Left']);
    vi.unstubAllGlobals();
  });

  it('reuses the arrival photo check on closeout without re-calling /assess, and shows no AI brief', async () => {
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
    const ref = React.createRef();
    mount({ ref, compact: true, request });
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    await act(async () => {});
    expect(document.body.textContent).not.toMatch(/AI brief|gemini|Fungal activity|Pre-spray check|before mixing fungicide/);
    act(() => ref.current.confirm());
    await screen.findByText('Photos confirmed');
    expect(request.mock.calls.some(([p]) => p.endsWith('/assess'))).toBe(false);
    expect(request.mock.calls.some(([p, o]) => p.endsWith('/confirm') && JSON.parse(o.body).assessmentId === 'la-pre-9')).toBe(true);
  });
});

