// @vitest-environment jsdom
import { useEffect } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Google's map is a stand-in: a marker is a button with its title, and its drag is called by hand.
const google = vi.hoisted(() => ({ map: null, markers: {}, lines: [], areas: [], loader: { isLoaded: true } }));
vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => google.loader,
  GoogleMap: function GoogleMap({ children, onLoad }) {
    useEffect(() => { onLoad(google.map); }, [onLoad]);
    return <div data-testid="map">{children}</div>;
  },
  MarkerF: (props) => { google.markers[props.title] = props; return <button type="button" onClick={props.onClick}>{`dot ${props.title}`}</button>; },
  OverlayViewF: ({ children }) => children,
  PolygonF: ({ path }) => { google.areas.push(path); return null; },
  PolylineF: ({ path, options }) => { google.lines.push([options.strokeColor, path]); return null; },
}));

import PageSwipe from '../admin/PageSwipe';
import DispatchMap from './DispatchMap';

const job = (id, name, lng = -82.4) => ({ id, customer_name: name, lat: 27.4, lng, window_start: '13:00:00' });
const stop = (id, name, patch) => ({ job: job(id, name), at: false, arrival: 781, late: false, ...patch });
const route = (id, name, stops, patch) => ({ tech: { id, name: `${name} Sample`, lat: 27.5, lng: -82.5, ...patch }, name, color: `#${id}${id}${id}`, stops, next: stops.find((row) => !row.at) });
const map = (props) => <DispatchMap routes={[]} done={[]} shown="all" onOpenTech={vi.fn()} onOpenJob={vi.fn()} {...props} />;
const words = () => screen.getAllByRole('button').map((button) => button.getAttribute('aria-label')).filter(Boolean);

beforeEach(() => {
  Object.assign(google, { map: { fitBounds: vi.fn(), overlayMapTypes: { push: vi.fn(), removeAt: vi.fn(), getArray: () => [] } }, markers: {}, lines: [], areas: [], loader: { isLoaded: true } });
  vi.stubGlobal('google', { maps: { Size: class {}, Point: class {}, LatLngBounds: class { extend() {} } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('with everyone on it, only the next stop of each and late ones carry their words', () => {
  const ann = route('111', 'Ann', [stop('a', 'Stop A.', { at: true, arrival: null }), stop('b', 'Stop B.'), stop('c', 'Stop C.'), stop('d', 'Stop D.', { late: true })]);
  const { rerender } = render(map({ routes: [ann, route('222', 'Bea', [stop('e', 'Stop E.')])], done: [job('f', 'Done F.')], loose: [job('g', 'Loose G.')] }));
  expect(words()).toEqual(['Stop B., 1:00, Arrives 1:05', 'Stop D., 1:00, Late, 1:05', 'Stop E., 1:00, Arrives 1:05', 'Ann Sample', 'Bea Sample']);
  // Each visit has its dot, also without words.
  expect(Object.keys(google.markers)).toEqual(['Done F.', 'Loose G.', 'Stop A.', 'Stop B.', 'Stop C.', 'Stop D.', 'Stop E.']);
  rerender(map({ routes: [ann], shown: '111' }));
  expect(words()).toEqual(['Stop B., 1:00, Arrives 1:05', 'Stop C., 1:00, Arrives 1:05', 'Stop D., 1:00, Late, 1:05', 'Ann Sample']);
});

it('a late stop is red, whatever the color of its technician', () => {
  render(map({ routes: [route('111', 'Ann', [stop('a', 'Stop A.'), stop('b', 'Stop B.', { late: true })])] }));
  expect(decodeURIComponent(google.markers['Stop A.'].icon.url)).toContain('fill="#111111111"');
  expect(decodeURIComponent(google.markers['Stop B.'].icon.url)).toContain('fill="#C8312F"');
});

it('the line goes from where they are through their stops, and not from someone who is out', () => {
  const stops = [stop('a', 'Stop A.'), { ...stop('b', 'Stop B.'), job: { ...job('b', 'Stop B.'), lat: null, lng: null } }, stop('c', 'Stop C.')];
  const { rerender } = render(map({ routes: [route('111', 'Ann', stops)] }));
  expect(google.lines.at(-1)[1]).toHaveLength(3);
  rerender(map({ routes: [route('111', 'Ann', stops, { out_today: true })] }));
  expect(google.lines.at(-1)[1]).toHaveLength(2);
});

it('a photo opens its technician, and a dot or its words the visit', () => {
  const [onOpenTech, onOpenJob] = [vi.fn(), vi.fn()];
  render(map({ routes: [route('111', 'Ann', [stop('a', 'Stop A.')])], onOpenTech, onOpenJob }));
  fireEvent.click(screen.getByRole('button', { name: 'Ann Sample' }));
  fireEvent.click(screen.getByRole('button', { name: 'dot Stop A.' }));
  fireEvent.click(screen.getByRole('button', { name: /^Stop A\./ }));
  expect(onOpenTech.mock.calls).toEqual([['111']]);
  expect(onOpenJob.mock.calls).toEqual([['a'], ['a']]);
});

it('shows everything once there is something, and again for someone else, but a truck that moves never moves the map', () => {
  const ann = (patch) => [route('111', 'Ann', [stop('a', 'Stop A.')], patch)];
  const { rerender } = render(map());
  expect(google.map.fitBounds).not.toHaveBeenCalled();
  rerender(map({ routes: ann() }));
  expect(google.map.fitBounds).toHaveBeenCalledTimes(1);
  rerender(map({ routes: ann({ lat: 27.6 }) }));
  expect(google.map.fitBounds).toHaveBeenCalledTimes(1);
  rerender(map({ routes: ann(), shown: '111' }));
  expect(google.map.fitBounds).toHaveBeenCalledTimes(2);
});

it('a dot dropped on a row gives the visit to them; elsewhere, and a finished visit, does nothing', () => {
  const drag = { start: vi.fn(), end: vi.fn(), drop: vi.fn() };
  const { container } = render(<><ul><li data-tech-card-id="t2"><b>Row</b></li></ul>{map({ routes: [route('111', 'Ann', [stop('a', 'Stop A.')])], done: [job('f', 'Done F.')], drag })}</>);
  let under = container.querySelector('b');
  document.elementFromPoint = () => under;
  const { onDragStart, onDragEnd } = google.markers['Stop A.'];
  onDragStart();
  onDragEnd({ domEvent: { clientX: 5, clientY: 5 } });
  expect(drag.start).toHaveBeenCalledWith('a');
  expect(drag.drop.mock.calls).toEqual([['a', 't2']]);
  under = screen.getByTestId('map');
  onDragEnd({ domEvent: { clientX: 5, clientY: 5 } });
  onDragEnd({});
  expect(drag.drop).toHaveBeenCalledTimes(1);
  expect(drag.end).toHaveBeenCalledTimes(3);
  expect(google.markers['Done F.'].draggable).toBe(false);
});

it('a dot that could be dragged is held still by saying so: the map library keeps the last answer it was given', () => {
  const routes = [route('111', 'Ann', [stop('a', 'Stop A.')])];
  const { rerender } = render(map({ routes, drag: { start: vi.fn(), end: vi.fn(), drop: vi.fn() } }));
  expect(google.markers['Stop A.'].draggable).toBe(true);
  rerender(map({ routes }));
  expect(google.markers['Stop A.'].draggable).toBe(false);
});

it('a photo that does not load, or was never taken, is their initials', () => {
  const photo = { avatar_url: 'https://photos.example/ann.jpg' };
  const { container } = render(map({ routes: [route('111', 'Ann', [], photo)] }));
  fireEvent.error(container.querySelector('img'));
  expect(screen.getByText('AS')).toBeInTheDocument();
});

it('says so when Google cannot be reached', () => {
  google.loader = { isLoaded: false, loadError: new Error('blocked') };
  render(map());
  expect(screen.getByRole('alert')).toHaveTextContent('The map did not load.');
});

it('keeps a sideways finger on the map for the map, not the page swipe', () => {
  vi.stubGlobal('innerWidth', 390);
  const openSection = vi.fn();
  render(
    <PageSwipe sections={['board', 'schedule']} active="board" onSelect={openSection}>
      <p>Rows</p>
      {map()}
    </PageSwipe>,
  );
  const swipe = (target) => {
    fireEvent.touchStart(target, { touches: [{ clientX: 300, clientY: 300 }] });
    fireEvent.touchMove(target, { touches: [{ clientX: 100, clientY: 300 }], cancelable: true });
    fireEvent.touchEnd(target, { touches: [] });
  };
  swipe(screen.getByTestId('map'));
  expect(openSection).not.toHaveBeenCalled();
  swipe(screen.getByText('Rows'));
  expect(openSection).toHaveBeenCalledWith('schedule');
});

it('the line follows the road where it is known, and the map is fitted to it once more when it comes', () => {
  const road = [{ lat: 27.5, lng: -82.5 }, { lat: 27.9, lng: -82.5 }, { lat: 27.4, lng: -82.4 }];
  const props = { routes: [route('111', 'Ann', [stop('a', 'Stop A.')])] };
  const { rerender } = render(map(props));
  expect(google.lines.at(-1)[1]).toHaveLength(2);
  rerender(map({ ...props, roads: { 111: road } }));
  expect(google.lines.at(-1)[1]).toEqual(road);
  expect(google.map.fitBounds).toHaveBeenCalledTimes(2);
  // Lost and back, or shorter: the map stays where the finger left it.
  rerender(map(props));
  rerender(map({ ...props, roads: { 111: road.slice(1) } }));
  expect(google.map.fitBounds).toHaveBeenCalledTimes(2);
});

it('outlines a storm warning, and does not move the map for it', () => {
  const storm = [{ lat: 27.6, lng: -82.3 }, { lat: 27.7, lng: -82.2 }, { lat: 27.5, lng: -82.1 }];
  const props = { routes: [route('111', 'Ann', [stop('a', 'Stop A.')])] };
  const { rerender } = render(map(props));
  rerender(map({ ...props, storms: [storm] }));
  expect(google.areas).toEqual([storm]);
  expect(google.map.fitBounds).toHaveBeenCalledTimes(1);
});

it('the line does not go back to a stop the truck left open, and nobody has to have a next stop', () => {
  render(map({ routes: [route('111', 'Ann', [stop('a', 'Stop A.', { left: true, arrival: null }), stop('b', 'Stop B.'), stop('c', 'Stop C.')])] }));
  expect(google.lines.at(-1)[1]).toHaveLength(3);
  cleanup();
  render(map({ routes: [{ ...route('111', 'Ann', [stop('a', 'Stop A.', { left: true, arrival: null })]), next: undefined }] }));
  expect(words()).toEqual(['Ann Sample']);
});
