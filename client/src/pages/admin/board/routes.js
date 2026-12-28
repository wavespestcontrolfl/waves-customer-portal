// admin-ui-standard: v1
// Each technician's day as the Board draws it: their color, and the stops they still have, in the order they drive them.
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { exactTime, roughTime, startTime } from '../../../components/schedule/timeWindow';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import { MOVING, OVER, byTime, stopOf, useClock } from './whereabouts';

const AT_STOP = ['on_site', 'wrapping_up'];
const readArrivals = () => adminFetch('/admin/dispatch/arrivals').then(({ arrivals }) => arrivals);

/** When everyone reaches their stops. Read again when a stop or a technician changes, and every minute, as the clock moves them too. */
export function useArrivals({ loading, techs, jobs }) {
  const minute = useClock();
  const stops = jobs.map((job) => [job.id, job.technician_id, job.status, job.window_start].join(' '));
  const people = techs.map((tech) => [tech.id, tech.status, tech.current_job_id].join(' '));
  return useOfficeList(loading ? null : readArrivals, [minute, ...stops, ...people].join());
}

// The stop they are at first, then the route. While its order is not known for each stop, by their times.
function stopsOf(tech, jobs, coming = []) {
  const here = AT_STOP.includes(tech.status) ? tech.current_job_id : null;
  const known = new Map(coming.map((stop, place) => [stop.job_id, { ...stop, place }]));
  const open = jobs.filter((job) => job.technician_id === tech.id && !OVER.includes(job.status));
  const inOrder = open.every((job) => known.has(job.id)) ? (a, b) => known.get(a.id).place - known.get(b.id).place : byTime;
  return open.sort((a, b) => (b.id === here) - (a.id === here) || inOrder(a, b)).map((job) => {
    const left = Boolean(known.get(job.id)?.left);
    const at = job.id === here && !left && Boolean(stopOf(tech, job));
    // Nobody is on the way to the stops of someone who is out.
    const { arrival_min: arrival = null, late = false, leave_by: leave = null, rain = null, storms = false, wind = null, heat = null } = (!at && !tech.out_today && known.get(job.id)) || {};
    return { job, at, left, arrival, late, leave: MOVING.includes(tech.status) ? null : leave, rain, storms, wind, heat };
  });
}

// "Adam", or the whole name when two share it.
function shortNames(techs) {
  const first = techs.map((tech) => String(tech.name || '').trim().split(/\s+/)[0]);
  return techs.map((tech, i) => (first.filter((name) => name === first[i]).length > 1 ? tech.name : first[i]) || 'Technician');
}

/** [{ tech, name, color, stops: [{ job, at, left, arrival, late, leave, rain, storms, wind, heat }], next }], in the order of `techs`. */
export function useRoutes({ techs, jobs, arrivals, colors }) {
  return useMemo(() => {
    const names = shortNames(techs);
    // By id, so a color stays with its person when the names change order.
    const ids = techs.map((tech) => tech.id).sort();
    return techs.map((tech, i) => {
      const stops = stopsOf(tech, jobs, arrivals?.[tech.id]);
      return { tech, name: names[i], color: colors[ids.indexOf(tech.id) % colors.length], stops, next: stops.find((stop) => !stop.at && !stop.left) };
    });
  }, [techs, jobs, arrivals, colors]);
}

const pinOf = ({ lat, lng }) => (lat == null || lng == null ? null : { lat, lng });

/** The road each technician drives, { [technicianId]: [{ lat, lng }] }: from where they are, through the stops they still have. One whose
 *  roads are not known is left out. Asked again when a stop changes or a truck moves, and
 *  every minute, as a road that did not come may come later; the server asks Google only for road it has not got. */
export function useRoads(routes) {
  const minute = useClock();
  const asked = routes.map(({ tech, stops }) => ({ id: tech.id, from: tech.out_today ? null : pinOf(tech), stops: stops.filter(({ left }) => !left).map(({ job }) => pinOf(job)).filter(Boolean) }))
    .filter(({ from, stops }) => stops.length + Boolean(from) > 1);
  const body = JSON.stringify({ routes: asked });
  const latest = useRef(body);
  useEffect(() => { latest.current = body; }, [body]);
  const read = useCallback(() => adminFetch('/admin/dispatch/roads', { method: 'POST', body: latest.current }).then(({ roads }) => roads), []);
  const { data, failed } = useOfficeList(asked.length ? read : null, `${minute} ${body}`);
  return (!failed && data) || {};
}

export const timeOf = (job) => startTime(job.window_start) || 'Any time';

/** "On site", "Report open", "Arrives 12:05", "Late, 1:10". Nothing when it is not known. */
export function arrivalWords({ at, left, arrival, late }) {
  if (left) return 'Report open';
  if (at) return 'On site';
  const time = arrival == null ? null : roughTime(arrival);
  if (late) return ['Late', time].filter(Boolean).join(', ');
  return time && `Arrives ${time}`;
}

/** "Leave by 12:40", when they have to set off soon to be there in time. */
export const leaveWords = ({ leave, late }) => (leave == null || late ? null : `Leave by ${exactTime(leave)}`);

/** What the weather is like when they get there, only where it matters: ["Storms 80%", "Wind 28 mph"]. Rain from half, as on the day list. */
export const weatherWords = ({ rain, storms, wind, heat }) => [
  rain >= 50 && `${storms ? 'Storms' : 'Rain'} ${rain}%`, wind && `Wind ${wind} mph`, heat && `Feels like ${heat}\u00b0`,
].filter(Boolean);
