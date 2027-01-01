// admin-ui-standard: v1
// Jobs linked with a visit that day (owner 2026-12-30): two equal buttons, all of them or only this one, no default. One home
// for what the cancel window and the move windows share, office and technician alike.
import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, UiSurface } from '../ui';
import { adminFetch } from '../../lib/adminFetch';
import { requestReason } from '../../lib/requestReason';
import { formatTimeWindow } from './timeWindow';

// The words on "only this one": lawn or pest, else the service's name, else its start when two jobs would read the same.
export const startOf = ({ start }) => formatTimeWindow(start).replace(':00', '');
export function onlyLabel(verb, { jobs }, serviceId) {
  const nameOf = ({ service }) => {
    if (/\blawn\b/i.test(service)) return 'lawn';
    return /\bpest control\b/i.test(service) && !/rodent|termite/i.test(service) ? 'pest' : service;
  };
  const opened = jobs.find((job) => job.id === serviceId) || {};
  const own = [nameOf, startOf].find((wordsOf) => wordsOf(opened) && jobs.filter((job) => wordsOf(job) === wordsOf(opened)).length === 1);
  return own ? `${verb} ${own(opened)} only` : `${verb} only this one`;
}

// A visit's day and start as the board holds them, or null when it has no plain start.
export function shownSlot({ scheduledDate, windowStart }) {
  const [day] = String(scheduledDate || '').split('T');
  return day && /^\d\d:\d\d/.test(windowStart || '') ? `${day} ${windowStart.slice(0, 5)}` : null;
}

// The jobs linked with this visit that may go with it (`path`: cancel-together or move-together). `checking` until the server
// answered: nothing is saved before the window can say there is another job. `recheck` after a refusal. `moved`: the opened job is no
// longer where this window shows it, or the jobs are no longer linked. `shown`: its day and start on
// screen, "2027-01-04 08:00". `hold`: either one, so a move window saves nothing. No `path`: this save takes one job, nothing is asked.
export function useLinkedJobs(serviceId, path, shown = null) {
  const [turn, setTurn] = useState(0);
  const [found, setFound] = useState({ checking: Boolean(path) });
  const shownAt = useRef(shown);
  const changed = useRef(false); // a save was refused because the jobs changed: only the same slot again lets this window save
  useEffect(() => {
    let live = true;
    setFound({ checking: Boolean(path) });
    if (!path) return undefined;
    adminFetch(`/admin/dispatch/${serviceId}/${path}`)
      .then(async (r) => { if (!r.ok) throw new Error('failed'); return (await r.json()).together || null; })
      .then((together) => {
        if (!live) return;
        const at = together && `${together.day} ${together.jobs.find((job) => job.id === serviceId)?.start}`;
        shownAt.current ||= at;
        setFound({ together, moved: (Boolean(at) || changed.current) && at !== shownAt.current });
      }, () => { if (live) setFound({ failed: true, moved: changed.current }); });
    return () => { live = false; };
  }, [serviceId, path, turn]);
  const recheck = () => setTurn((n) => n + 1);
  const refused = (err) => {
    if (err?.code !== 'jobs_changed') return;
    changed.current = true;
    recheck();
  };
  return { ...found, hold: Boolean(found.checking || found.moved), recheck, refused };
}

// Saves a move: every job the window listed when `body` carries their `stamp`, else `alone(body)`, the window's own request for
// this visit. Answers what the server saved; throws its reason, with `code`, when nothing moved.
export async function saveMove(serviceId, body, alone) {
  if (!body.stamp) return alone(body);
  const r = await adminFetch(`/admin/dispatch/${serviceId}/move-together`, { method: 'POST', body });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(requestReason(json?.error, r.status, 'POST')), { code: json?.code });
  return json;
}

/** Which jobs are linked, for a move window. `newDay`: the move changes the date. */
export function LinkedMoveLines({ linked, serviceId, newDay }) {
  if (linked?.moved) return <p role="alert" className="text-14 text-ink-primary">These jobs changed. Close this and open it again.</p>;
  if (linked?.failed) {
    return (
      <div role="alert" className="space-y-2">
        <p className="text-14 text-ink-primary">Could not check for linked jobs.</p>
        <Button variant="ghost" onClick={linked.recheck}>Retry</Button>
      </div>
    );
  }
  if (!linked?.together) return null;
  const { jobs } = linked.together;
  const others = jobs.filter((job) => job.id !== serviceId).map((job) => [job.service, startOf(job)].filter(Boolean).join(', '));
  return (
    <div className="space-y-1 break-words text-14 text-ink-primary">
      <p>Linked with {others.join(' and ')}</p>
      {newDay && jobs.some((job) => job.plan) && <p className="text-ink-secondary">{jobs.length === 2 ? 'Move both' : `Move all ${jobs.length}`} leaves later visits where they are.</p>}
    </div>
  );
}

/** The footer both move windows share: the two choices, one under the other, when a job is linked. */
export const linkedFooter = (linked) => (linked?.together ? '!grid grid-cols-1' : undefined);

export function LinkedMoveButtons({ together, serviceId, disabled, onBoth, onOne }) {
  const count = together.jobs.length;
  return (
    <>
      <Button onClick={onBoth} disabled={disabled}>{count === 2 ? 'Move both' : `Move all ${count}`}</Button>
      <Button onClick={onOne} disabled={disabled}>{onlyLabel('Move', together, serviceId)}</Button>
    </>
  );
}

// Edit appointment asks after Save: the same two choices, over the form.
function LinkedMoveQuestion({ linked, service, newDay, onAnswer, onClose }) {
  const { together, hold } = linked;
  return (
    <UiSurface density="comfortable">
      <Dialog open className="admin-shell-v2 staff-visit-move" onClose={onClose} layer={1100} aria-label="Move linked jobs">
        <DialogHeader onClose={onClose}><DialogTitle>Move</DialogTitle></DialogHeader>
        <DialogBody><LinkedMoveLines linked={linked} serviceId={service.id} newDay={newDay} /></DialogBody>
        <DialogFooter className={linkedFooter({ together: true })}>
          {together
            ? <LinkedMoveButtons together={together} serviceId={service.id} disabled={hold} onBoth={() => onAnswer(together.stamp)} onOne={() => onAnswer()} />
            : <Button disabled={hold} onClick={() => onAnswer()}>Save</Button>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}

/**
 * Edit appointment's Save when it moves a visit that may be linked. `moves`: the date or start changed. ask(save, options) saves at
 * once, or opens question(save): `linkedStamp` goes with the save when all of them go, and the server moves them once the details
 * are saved.
 */
export function useLinkedEdit(service, { moves, newDay }) {
  const linked = useLinkedJobs(service.id, moves ? 'move-together' : null, shownSlot(service));
  const [asked, setAsked] = useState(null);
  const ask = (save, options = {}) => (linked.together || linked.hold || linked.failed ? setAsked(options) : save(options));
  const question = (save) => asked && (
    <LinkedMoveQuestion
      linked={linked} service={service} newDay={newDay} onClose={() => setAsked(null)}
      onAnswer={async (linkedStamp) => {
        setAsked(null);
        await save({ ...asked, linkedStamp });
        linked.recheck(); // still open: the save was refused
      }}
    />
  );
  // The button the form's later-visits line is about: with "Move both" those visits stay.
  const lead = linked.together ? onlyLabel('Move', linked.together, service.id) : undefined;
  return { ask, question, lead, recheck: linked.recheck };
}
