// @vitest-environment jsdom
// Video and Photos on Complete service (GATE_VISIT_CAPTURE): what the server found fills the note, the photos and the
// trap map, and finishing the visit saves the map first.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const saveVisitPhotos = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('../../lib/glasses-stop-photos', async (original) => ({ ...(await original()), saveVisitPhotos }));
vi.mock('../../lib/service-photo-recovery', async (original) => ({ ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }) }));
vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: async (file) => ({ data: `data:image/jpeg;base64,${btoa(file.name)}`, name: file.name, capturedAt: '2026-12-27T15:00:00.000Z' }),
  completionPhotoFromUrl: async (data) => ({ data }),
}));
vi.mock('../../pages/admin/SchedulePage', () => ({
  StationMarkingStep: ({ map, stations, hint, onMoveStation }) => (
    <div>
      <p data-testid="hint">{hint}</p>
      <img alt="Home" src={map.image.url} />
      {stations.map((trap) => <button key={trap.key} type="button" onClick={() => onMoveStation(trap.key, { cx: 0.9, cy: 0.9 })}>{`pin ${trap.number}${trap.shape ? '' : ' waiting'}`}</button>)}
    </div>
  ),
}));
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FastCompleteRodentTrappingSheet from './FastCompleteRodentTrappingSheet';
import VisitCapture from './VisitCapture';

vi.setConfig({ testTimeout: 20000 });
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); saveVisitPhotos.mockClear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const VISIT = { id: 'svc-r', customerId: 'cust-1', serviceKey: 'rodent_trapping', serviceType: 'Rodent Trapping Service', scheduledDate: '2026-12-27', address: { line1: '100 Sample Street' }, status: 'confirmed' };
const pin = (number, label) => ({ id: `t${number}`, number, label, program: 'trapping', geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 } });
const mapWith = (...pins) => ({
  available: true, stationsLoaded: true, stations: pins, nextStationNumberByProgram: { trapping: pins.length + 1 },
  image: { url: 'google.png', width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 },
});
const COUNTY = { url: 'county.jpg', photo: 'manatee_2026_rgb/27.40000,-82.50000', width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 };
const FOUND = {
  id: 'c1', status: 'ready', note: 'Droppings in the attic.', map: COUNTY, stills: {},
  places: [{ name: 'Attic', frame: 1, pin: { cx: 0.5, cy: 0.25 } }, { name: 'Garage', frame: 2, pin: null }],
  pictures: [{ frame: 1, caption: 'Trap in the attic', slot: null }, { frame: 2, caption: 'Droppings', slot: 'trapping_signs' }],
};

function requestWith({ maps = [mapWith()], offer = { enabled: true, video: true, pictures: {} }, photos = async () => ({ capture: FOUND }) } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.includes('/visit-captures/')) return path.endsWith('/photos') ? photos() : offer;
    if (path.endsWith('/fast-context')) return { enabled: true, eligible: true, service: VISIT, trapsOut: maps[0].stations.length > 0, wrapUp: false };
    if (path.endsWith('/property-map')) return maps.length > 1 ? maps.shift() : maps[0];
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  return { request, sent: (end) => JSON.parse(calls.findLast((call) => call.path.endsWith(end)).options.body), order: () => calls.map((call) => call.path.split('/').pop()) };
}
const openTraps = (setup) => {
  const server = requestWith(setup);
  render(<FastCompleteRodentTrappingSheet service={{ id: 'svc-r', customerName: 'Pat Sample', serviceType: VISIT.serviceType }} request={server.request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} />);
  return server;
};
const take = async (...names) => fireEvent.change(await screen.findByLabelText('Photos file'), { target: { files: names.map((name) => new File(['x'], name, { type: 'image/jpeg' })) } });
const button = (name) => screen.getByRole('button', { name });
const footer = () => document.querySelector('.tech-visit-complete');

describe('trapping', () => {
  test('photos fill the note, the pins and the pictures; Complete saves the map, then sends the visit', async () => {
    const server = openTraps({ maps: [mapWith(), mapWith(pin(1, 'Attic'), pin(2, 'Garage'))] });
    await screen.findByLabelText('Photos file');
    // Video and Photos take the place of an empty named photo; one that a picture fills shows.
    expect(screen.queryByRole('button', { name: 'Add Signs or way in photo' })).toBeNull();
    await take('attic.jpg', 'garage.jpg');
    await screen.findByRole('button', { name: /^1\. Attic/ });
    expect(screen.getByDisplayValue('Droppings in the attic.')).toBeTruthy();
    expect(screen.getByAltText('Home').getAttribute('src')).toBe('county.jpg');
    expect(screen.getByTestId('hint').textContent).toBe('Drag a pin to move it.');
    await screen.findByRole('button', { name: 'Retake Signs or way in photo' });
    expect(saveVisitPhotos.mock.calls[0][1].map((photo) => photo.caption)).toEqual(['Trap in the attic']);
    // Nobody could tell where the garage trap is, so it is placed by hand.
    expect(screen.getByText('Place trap 2 on the map, or remove it.')).toBeTruthy();
    fireEvent.click(button('pin 2 waiting'));
    fireEvent.click(button(/^2\. Garage/));
    fireEvent.change(screen.getByLabelText('Where trap 2 is'), { target: { value: 'Garage door' } });
    expect(screen.queryByRole('button', { name: 'Save map' })).toBeNull();

    fireEvent.click(footer());
    await screen.findByText('Service complete');
    expect(server.sent('/stations').stations).toMatchObject([
      { label: 'Attic', shape: { cx: 0.5, cy: 0.25, ref: { photo: COUNTY.photo } }, from: { capture: 'c1', place: 0 } },
      { label: 'Garage door', shape: { cx: 0.9, cy: 0.9 }, from: { capture: 'c1', place: 1 } },
    ]);
    expect(server.order().filter((step) => ['stations', 'complete'].includes(step))).toEqual(['stations', 'complete']);
    const body = server.sent('/complete');
    expect(body.termiteStations.map((entry) => entry.id)).toEqual(['t1', 't2']);
    expect(body.structuredFindings.values).toMatchObject({ trap_visit_type: 'Initial setup', traps_checked: '2' });
  });

  test('a check shows each trap with its last picture and marks it with a tap', async () => {
    openTraps({ maps: [mapWith(pin(1, 'Attic'), pin(2, 'Garage'))], offer: { enabled: true, video: true, pictures: { t1: 'attic.jpg' } } });
    const attic = await screen.findByRole('button', { name: '1. Attic' });
    await waitFor(() => expect(button('1. Attic').querySelector('img').getAttribute('src')).toBe('attic.jpg'));
    expect(screen.queryByRole('button', { name: 'Video' })).toBeNull();
    // With no Video or Photos on a check, its own photo stays.
    expect(button('Add Signs or way in photo')).toBeTruthy();
    expect((await screen.findByTestId('hint')).textContent).toBe('Drag a pin to move it. Tap a trap below to mark it.');
    fireEvent.click(attic);
    expect(button(/^1\. Attic/).textContent).toContain('Capture');
  });

  test('photos that could not be read are kept on the visit', async () => {
    openTraps({ photos: async () => { throw Object.assign(new Error('This month’s limit for AI reading is used up. Fill in the form by hand.'), { status: 409 }); } });
    await take('one.jpg', 'two.jpg');
    await screen.findByText('This month’s limit for AI reading is used up. Fill in the form by hand.');
    expect(saveVisitPhotos.mock.calls[0][1]).toHaveLength(2);
  });

  test('Close asks before it loses a pin that was moved', async () => {
    openTraps({ maps: [mapWith(pin(1, 'Attic'))] });
    fireEvent.click(await screen.findByRole('button', { name: 'pin 1' }));
    fireEvent.click(button('Close'));
    expect(await screen.findByText('Discard unsaved changes?')).toBeTruthy();
  });

  test('the visit waits for photos being read, and after a minute it can go without them', async () => {
    let answer;
    openTraps({ photos: () => new Promise((done) => { answer = () => done({ capture: FOUND }); }) });
    await screen.findByLabelText('Photos file');
    const late = vi.spyOn(window, 'setTimeout');
    await take('one.jpg');
    await waitFor(() => expect(answer).toBeTruthy());
    expect(footer().disabled).toBe(true);
    expect(screen.getByText('Reading the photos')).toBeTruthy();
    act(() => late.mock.calls.find(([, ms]) => ms === 60000)[0]());
    expect(screen.getByText('Still reading the photos. Finish now and they are left out.')).toBeTruthy();
    expect(screen.queryByText('Reading the photos')).toBeNull();
    answer();
    await waitFor(() => expect(screen.queryByText(/Still reading/)).toBeNull());
  });

  test('off, the sheet is as it was', async () => {
    openTraps({ offer: { enabled: false } });
    expect(await screen.findByText('No traps on the map')).toBeTruthy();
    expect(button('Add Traps photo')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Photos' })).toBeNull();
  });
});

describe('the buttons', () => {
  const show = (server, props = {}) => render(<VisitCapture service={{ id: 'svc-1' }} work="lawn" request={server.request} onNote={vi.fn()} {...props} />);

  test('photo-only work has no Video button', async () => {
    show(requestWith({ offer: { enabled: true, video: false, pictures: {} } }));
    expect(await screen.findByRole('button', { name: 'Photos' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Video' })).toBeNull();
  });

  test('a video is sent as it is, read, and its pictures fill the named photos', async () => {
    const still = `data:image/jpeg;base64,${btoa('still')}`;
    const answers = [{ capture: { id: 'c1', status: 'reading' } }, { capture: { ...FOUND, heard: false, places: [], stills: { 1: still, 2: still }, pictures: [{ frame: 1, caption: '', slot: 'front' }, { frame: 2, caption: 'Thin by the oak', slot: null }] } }];
    const request = vi.fn(async (path) => {
      if (path.includes('/captures/')) return answers.shift();
      return path.includes('/video') ? { capture: { id: 'c1', status: 'waiting' } } : { enabled: true, video: true, pictures: {} };
    });
    const onSlot = vi.fn(() => true);
    show({ request }, { onSlot });
    const film = new File(['x'], 'lap.mov', { type: 'video/quicktime' });
    // The portal's security policy (server/index.js) lets a page fetch no data: link.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('blocked'); }));
    fireEvent.change(await screen.findByLabelText('Video file'), { target: { files: [film] } });
    await screen.findByText('The talking could not be heard.', {}, { timeout: 9000 });
    const upload = request.mock.calls.find(([path]) => path.includes('/video'));
    expect(upload[0]).toContain('/video?work=lawn');
    expect(upload[1].body).toBe(film);
    vi.unstubAllGlobals();
    expect(onSlot).toHaveBeenCalledExactlyOnceWith('front', expect.any(File));
    expect(onSlot.mock.calls[0][1].size).toBe('still'.length);
    expect(saveVisitPhotos.mock.calls[0][1].map((photo) => photo.caption)).toEqual(['Thin by the oak']);
  });

  test('a read that ends after the sheet closed fills it in when it opens again', async () => {
    let answer;
    const server = requestWith({ photos: () => new Promise((done) => { answer = () => done({ capture: FOUND }); }) });
    const first = show(server);
    await take('front.jpg');
    await waitFor(() => expect(answer).toBeTruthy());
    first.unmount();
    answer();
    // The trapping sheet holds a second capture, with no work of its own: it leaves the read alone.
    const idle = vi.fn();
    show(server, { onNote: idle, work: undefined });
    const onNote = vi.fn();
    show(server, { onNote });
    await waitFor(() => expect(onNote).toHaveBeenCalledExactlyOnceWith('Droppings in the attic.'));
    expect(idle).not.toHaveBeenCalled();
  });
});
