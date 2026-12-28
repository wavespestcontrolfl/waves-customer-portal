// admin-ui-standard: v1
/**
 * <DispatchMap>: Board's map, which fills its parent. Google Maps via @react-google-maps/api (pinned 2.20.8 in client/package.json:
 * DON'T let the version float; minor bumps of map libs have a history of quietly breaking marker rendering).
 *
 * It draws the routes it is given: each technician's photo where they are, a line through the stops they still have, and a dot per
 * stop. A line follows the roads where they are known (`roads`), and is straight where they are not. A finished stop is a small
 * check, a late one is red, one nobody has is gray. With every technician on the map only the next stop and late ones carry their
 * words; with one, each stop does. The area of a storm warning (`storms`) has a red outline.
 *
 * Drag to reassign (a wide screen with everyone on it): on dragend the drop point is hit-tested against the rows with
 * document.elementFromPoint, up to a [data-tech-card-id] ancestor, and drag.drop(jobId, techId) saves it. Elsewhere it does
 * nothing. The dragged position is never kept, so the next render puts the dot back. Markers live outside React's tree, so
 * @dnd-kit's sensors do not reach them.
 *
 * The API key is VITE_GOOGLE_MAPS_API_KEY and MUST be HTTP-referrer restricted in the Google Cloud Console.
 */
import { useEffect, useRef, useState } from 'react';
import { GoogleMap, MarkerF, OverlayViewF, PolygonF, PolylineF, useJsApiLoader } from '@react-google-maps/api';
import { arrivalWords, timeOf } from '../../pages/admin/board/routes';
import { customerOf } from '../../pages/admin/board/whereabouts';
import { cn } from '../ui';
import { nameGoesOver } from './nameRoom';
import RainRadar from './RainRadar';
import TechPhoto from './TechPhoto';

const MAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';

// Manatee/Sarasota core, until there is something to show.
const DEFAULT_CENTER = { lat: 27.4989, lng: -82.5748 };
const FILLS = { width: '100%', height: '100%' };
// About half a mile around each point, so one stop alone is not shown from its roof.
const AROUND = 0.008;
// Room for the words beside a dot at the edge, and at the top for the Rain button.
const EDGES = { top: 72, right: 40, bottom: 44, left: 40 };

// One per technician, dark enough to read on Google's light map. None is red or gray: those mean late and nobody's.
export const TECH_COLORS = ['#04395E', '#F0A500', '#0A7EC2', '#2E7D32', '#6D28D9', '#8A4B08'];
// White does not read on the gold one.
const NAME_INK = { '#F0A500': '#04395E' };
const LATE = '#C8312F';
const STORM = { strokeColor: LATE, strokeWeight: 3, fillColor: LATE, fillOpacity: 0.12, clickable: false, zIndex: 0 };
const NOBODY = '#71717A';
const DONE = '#64748B';

const pinOf = ({ lat, lng }) => (lat == null || lng == null ? null : { lat, lng });

// Each one takes a finger-sized 44 px. `span` is how many units of the drawing, whose middle is 14, fill that.
const TOUCH = 44;
function iconOf(shape, span) {
  const corner = 14 - span / 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${TOUCH}" height="${TOUCH}" viewBox="${corner} ${corner} ${span} ${span}">${shape}</svg>`;
  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new window.google.maps.Size(TOUCH, TOUCH),
    anchor: new window.google.maps.Point(TOUCH / 2, TOUCH / 2),
  };
}
const dot = (color) => iconOf(`<circle cx="14" cy="14" r="8" fill="${color}" stroke="white" stroke-width="2.5"/>`, 36);
const check = () => iconOf(`<circle cx="14" cy="14" r="9" fill="${DONE}" stroke="white" stroke-width="2"/><path d="M10 14.2l2.8 2.8 5.2-5.6" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`, 44);

/** The words beside a stop. On the right half of the map they stand to its left, so they stay on it. */
function StopLabel({ stop, left, onOpen }) {
  const { job, late } = stop;
  const offset = (width, height) => ({ x: left ? -width - 14 : 14, y: -height / 2 });
  return (
    <OverlayViewF position={pinOf(job)} mapPaneName="floatPane" zIndex={late ? 3 : 2} getPixelPositionOffset={offset}>
      <button type="button" onClick={onOpen} aria-label={[customerOf(job), timeOf(job), arrivalWords(stop)].filter(Boolean).join(', ')}
        className="flex h-11 items-center border-0 bg-transparent p-0 text-14 font-medium text-zinc-900 u-focus-ring">
        <span className="flex h-8 items-center gap-1 whitespace-nowrap rounded-md bg-white px-2 shadow-md">
          <span className={cn('font-semibold u-nums', late && 'text-alert-fg')}>{late ? 'Late' : timeOf(job)}</span>
          <span className="max-w-[8rem] truncate">{customerOf(job)}</span>
        </span>
      </button>
    </OverlayViewF>
  );
}

function TechMarker({ route: { tech, name, color }, over, onOpen }) {
  // The photo is 40 px high: its middle stands on where they are, and the name hangs under it, or stands over it.
  return (
    <OverlayViewF position={pinOf(tech)} mapPaneName="floatPane" zIndex={4} getPixelPositionOffset={(width, height) => ({ x: -width / 2, y: over ? 20 - height : -20 })}>
      <button type="button" onClick={onOpen} aria-label={tech.name} className={cn('flex min-w-11 items-center gap-0.5 border-0 bg-transparent p-0 u-focus-ring', over ? 'flex-col-reverse' : 'flex-col')}>
        <TechPhoto tech={tech} color={color} />
        <span className="whitespace-nowrap rounded-md px-2 text-14 font-semibold" style={{ backgroundColor: color, color: NAME_INK[color] || 'white' }}>{name}</span>
      </button>
    </OverlayViewF>
  );
}

function RouteLine({ route: { tech, color, stops }, road }) {
  const path = road || [tech.out_today ? null : pinOf(tech), ...stops.filter(({ left }) => !left).map(({ job }) => pinOf(job))].filter(Boolean);
  if (path.length < 2) return null;
  return (
    <>
      <PolylineF path={path} options={{ strokeColor: 'white', strokeWeight: 7, clickable: false, zIndex: 1 }} />
      <PolylineF path={path} options={{ strokeColor: color, strokeWeight: 4, clickable: false, zIndex: 2 }} />
    </>
  );
}

const rowUnder = ({ domEvent } = {}) => (
  domEvent?.clientX == null ? null : document.elementFromPoint(domEvent.clientX, domEvent.clientY)?.closest('[data-tech-card-id]')?.dataset.techCardId || null
);

function JobMarker({ job, icon, zIndex, onOpen, drag }) {
  const position = pinOf(job);
  if (!position) return null;
  const end = (event) => {
    const techId = rowUnder(event);
    if (techId) drag.drop(job.id, techId);
    drag.end(job.id, techId);
  };
  // Said either way: a marker keeps the last answer it was given.
  const moves = drag ? { draggable: true, onDragStart: () => drag.start(job.id), onDragEnd: end } : { draggable: false };
  return <MarkerF position={position} icon={icon} title={customerOf(job)} zIndex={zIndex} onClick={onOpen} {...moves} />;
}

/** Shows everything once there is something to show, again when someone else is picked, and once more when their roads come, which may go around. A new position never moves the map from under a finger. */
function useFit(map, points, shown, roads) {
  const fitted = useRef({});
  useEffect(() => {
    const had = fitted.current;
    if (!map || !points.length || (had.map === map && had.shown === shown && (had.roads || !roads))) return;
    fitted.current = { map, shown, roads };
    const bounds = new window.google.maps.LatLngBounds();
    for (const { lat, lng } of points) {
      bounds.extend({ lat: lat - AROUND, lng: lng - AROUND });
      bounds.extend({ lat: lat + AROUND, lng: lng + AROUND });
    }
    map.fitBounds(bounds, EDGES);
  }, [map, points, shown, roads]);
}

const middleOf = (points) => {
  const lngs = points.map(({ lng }) => lng);
  return (Math.min(...lngs) + Math.max(...lngs)) / 2;
};

/** `routes` are the ones to show, `shown` says whose they are ("all", or a technician), `loose` the visits nobody has. */
export default function DispatchMap({ routes, roads = {}, storms = [], done, loose = [], shown, gestureHandling = 'auto', onOpenTech, onOpenJob, drag }) {
  const { isLoaded, loadError } = useJsApiLoader({ id: 'google-map-script', googleMapsApiKey: MAPS_KEY });
  const [map, setMap] = useState(null);
  const [zoom, setZoom] = useState(11);
  const stops = routes.flatMap((route) => route.stops.map((stop) => ({ ...stop, route })));
  const people = routes.filter(({ tech }) => pinOf(tech));
  const points = [...people.map(({ tech }) => tech), ...stops.map(({ job }) => job), ...loose].map(pinOf).filter(Boolean);
  const driven = routes.flatMap((route) => roads[route.tech.id] || []);
  useFit(map, [...points, ...driven], shown, driven.length > 0);

  if (loadError) return <div role="alert" className="absolute inset-0 flex items-center justify-center p-4 text-center text-14 text-alert-fg">The map did not load.</div>;
  if (!isLoaded) return <div className="absolute inset-0 flex items-center justify-center text-14 text-ink-secondary">Loading</div>;

  const middle = middleOf(points);
  const worded = stops.filter((stop) => pinOf(stop.job) && !stop.at && (shown !== 'all' || stop.late || stop.job === stop.route.next?.job));
  const words = worded.map(({ job }) => ({ at: pinOf(job), text: `${timeOf(job)} ${customerOf(job)}`, left: job.lng > middle }));
  return (
    <div className="absolute inset-0" data-own-swipe>
      <GoogleMap mapContainerStyle={FILLS} center={DEFAULT_CENTER} zoom={11} onLoad={setMap} onIdle={() => setZoom(map?.getZoom() ?? zoom)}
        options={{ gestureHandling, streetViewControl: false, mapTypeControl: false, fullscreenControl: false, isFractionalZoomEnabled: true }}>
        {storms.map((area, place) => <PolygonF key={place} path={area} options={STORM} />)}
        {routes.map((route) => <RouteLine key={route.tech.id} route={route} road={roads[route.tech.id]} />)}
        {done.map((job) => <JobMarker key={job.id} job={job} icon={check()} zIndex={1} onOpen={() => onOpenJob(job.id)} />)}
        {loose.map((job) => <JobMarker key={job.id} job={job} icon={dot(NOBODY)} zIndex={2} onOpen={() => onOpenJob(job.id)} drag={drag} />)}
        {stops.map(({ job, late, route }) => (
          <JobMarker key={job.id} job={job} icon={dot(late ? LATE : route.color)} zIndex={3} onOpen={() => onOpenJob(job.id)} drag={drag} />
        ))}
        {worded.map((stop) => <StopLabel key={stop.job.id} stop={stop} left={stop.job.lng > middle} onOpen={() => onOpenJob(stop.job.id)} />)}
        {people.map((route) => <TechMarker key={route.tech.id} route={route} over={nameGoesOver({ at: pinOf(route.tech), name: route.name }, words, zoom)} onOpen={() => onOpenTech(route.tech.id)} />)}
      </GoogleMap>
      {map && <RainRadar map={map} />}
    </div>
  );
}
