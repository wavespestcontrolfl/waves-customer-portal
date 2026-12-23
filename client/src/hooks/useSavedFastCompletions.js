// client/src/hooks/useSavedFastCompletions.js
//
// Tech Home's view of the Fast Complete attempts saved on this device for
// the signed-in operator (useFastCompleteSubmit writes them before each
// send). It scans the device, lists the attempts, and answers a tap: open
// the sheet that made the saved attempt, block when a saved attempt cannot
// be read, or route the visit as usual. Moved out of TechHomePage so the
// page adds no decisions of its own (GitHub Codex P2 on #5979).
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getFastCompletionAttempt,
  hasFastCompletionMarker,
  listFastCompletionAttempts,
  listFastCompletionMarkers,
  pruneFastCompletionAttempts,
} from '../lib/completion-resume-store';
import { isConsultationVisit } from '../lib/consultationVisit';

export const SAVED_COMPLETION_READ_NOTICE = 'Could not read the completion saved on this device. Tap to try again.';

// A durable retry must reopen the sheet that prepared its exact body even if
// the live route now says completed. Report-flow bodies overlap the typed
// findings used by the lawn and Tree & Shrub sheets, so their frozen report
// base wins; the remaining findings type identifies the focused sheet.
// An assessment attempt saved before the sheet tagged them, read from the
// attempt itself: its summary ('Assessment · <outcome>', 'won' for a converted
// consultation, which sends no outcome; no other sheet's summary has this
// shape) or the visit its body froze (expectedVisit, the Waves Assessment
// name). On today's route, the row says the same; an off-route row has none.
const UNTAGGED_ASSESSMENT_SUMMARY = /^Assessment · (won|warm|cold|lost)$/;
function isUntaggedAssessment(attempt, service) {
  if (UNTAGGED_ASSESSMENT_SUMMARY.test(String(attempt.summary || ''))) return true;
  if (isConsultationVisit({ serviceType: attempt.body.expectedVisit?.serviceType })) return true;
  return !service?.fastCompletionRecoveryOnly && isConsultationVisit(service);
}

export function savedCompletionKind(attempt, service) {
  const body = attempt?.body;
  if (!body || typeof body !== 'object') return null;
  // A tag the sheet saved wins: the lawn visit sheet shares its findings type
  // with the lawn re-service sheet.
  if (attempt.sheet === 'lawn_visit') return 'lawn_visit';
  // A mosquito plan visit has no typed findings to name its sheet.
  if (attempt.sheet === 'mosquito') return 'mosquito';
  // The Waves Assessment sheet's attempt. One it saved before it tagged them
  // reads by the consultation outcome, which no other sheet sends.
  if (attempt.sheet === 'assessment' || Object.hasOwn(body, 'consultationOutcome')) return 'assessment';
  if (Object.hasOwn(body, 'reportDraftBase')) return 'report';
  if (body.structuredFindings?.type === 'tree_shrub') return 'tree_shrub';
  if (body.structuredFindings?.type === 'one_time_lawn_treatment') return 'lawn_reservice';
  if (['termite_treatment', 'termite_inspection', 'rodent_trapping'].includes(body.structuredFindings?.type)) return body.structuredFindings.type;
  if (isUntaggedAssessment(attempt, service)) return 'assessment';
  return 'pest';
}

// When a saved completion was stored on this device, for the picker, which
// otherwise shows nothing that tells two off-route attempts apart (GitHub
// Codex P2 on 102b99cb1b).
export function savedAtLabel(storedAt) {
  const when = Number(storedAt);
  if (!Number.isFinite(when) || when <= 0) return '';
  return new Date(when).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// The Project Report list with this device's saved attempts: a route visit
// with one stays listed even when it reads completed or the route failed to
// load, and an attempt whose visit left today's route is listed on its own.
export function withSavedCompletions(routeServices, { saved, myServices, scheduleError, selectedVisitKey }) {
  const onRoute = routeServices.filter((service) => !scheduleError || saved.serviceIds.has(String(service.id)));
  if (selectedVisitKey) return onRoute;
  const offRoute = [...saved.attempts.values()]
    .filter((attempt) => !myServices.some((service) => String(service.id) === attempt.serviceId))
    .map((attempt) => ({
      id: attempt.serviceId, customerName: 'Saved completion',
      serviceType: attempt.summary || 'Unfinished completion', status: 'unknown',
      savedAt: attempt.storedAt, fastCompletionRecoveryOnly: true,
    }));
  return [...onRoute, ...offRoute];
}

// Tech Home's Project Report tool: it waits for the first device scan, names
// a lone saved attempt, and after a failed read says so and stays tappable
// (the tap scans again).
export function projectReportTool({ saved, projectServices, loading, onClick }) {
  const checking = loading || saved.checkPending;
  const soleSaved = projectServices.length === 1 && saved.serviceIds.has(String(projectServices[0].id));
  let label = 'Project Report';
  if (checking) label = 'Checking Saved Completions…';
  else if (soleSaved) label = 'Recover Completion';
  const description = saved.readNotice
    || (soleSaved ? 'Open the completion saved on this device' : 'Open the existing service report workflow');
  return {
    label, description, icon: 'project', onClick,
    disabled: checking || (projectServices.length === 0 && !saved.readNotice),
  };
}

// Marker-only entries for an unreadable device: enough to list and tap.
function markedAttempts(operatorId) {
  return new Map(listFastCompletionMarkers(operatorId).map((serviceId) => [serviceId, { serviceId, summary: '', storedAt: 0 }]));
}

// The scan without one service's attempt: a tap's own read found it gone.
function withoutAttempt(scan, serviceId) {
  if (!scan.attempts.has(String(serviceId))) return scan;
  const attempts = new Map(scan.attempts);
  attempts.delete(String(serviceId));
  return { ...scan, attempts };
}

// `schedule` and `openSheets` only re-trigger the scan: a route refresh or a
// sheet that opened or closed may have changed what the device holds.
export default function useSavedFastCompletions({ operatorId, schedule, openSheets = [] }) {
  const [scan, setScan] = useState(() => ({ operatorId: null, attempts: new Map() }));
  const [readNotice, setReadNotice] = useState('');
  // Bumped by a tap while the device read failed: the tap scans again.
  const [scanTick, setScanTick] = useState(0);
  const tapSeq = useRef(0);
  const operatorRef = useRef(operatorId);
  operatorRef.current = operatorId;
  // The services this device's last scan holds a saved attempt for, as a tap
  // reads them.
  const knownIds = useRef(new Set());

  // The store's own retention only: /complete takes an overdue visit's retry
  // from its assigned technician at any age (no date cutoff;
  // completionOwnershipError), so nothing shorter may drop one (GitHub Codex
  // P2 on b1ebfd50ce).
  useEffect(() => { pruneFastCompletionAttempts().catch(() => {}); }, []);

  // Attempts remain reachable after midnight or a move removes the service
  // from today's route. Device ownership is independent of current
  // assignment; the server still verifies access and the original visit
  // before any write.
  useEffect(() => {
    let active = true;
    listFastCompletionAttempts(operatorId).then((result) => {
      if (!active) return;
      // An unreadable device keeps the last list this operator had: a passing
      // storage failure must not drop saved completions. The saved markers
      // join it (all of it, on a reload), so a completed or off-route visit
      // saved since the last good scan is still listed to tap. When there are any, it says so and the
      // next tap scans again; a device that cannot store them at all (a
      // private window) has none to lose and stays quiet (GitHub Codex P2s on
      // 458cc517e5 and #5979).
      if (!result.available) {
        setScan((current) => ({
          operatorId,
          attempts: new Map([...markedAttempts(operatorId), ...(current.operatorId === operatorId ? current.attempts : [])]),
        }));
        if (knownIds.current.size || listFastCompletionMarkers(operatorId).length) setReadNotice(SAVED_COMPLETION_READ_NOTICE);
        return;
      }
      const listed = new Map(result.attempts.map((attempt) => [attempt.serviceId, attempt]));
      setScan({ operatorId, attempts: listed });
      // A good scan clears a read failure.
      setReadNotice('');
    });
    return () => { active = false; };
  }, [schedule, operatorId, scanTick, ...openSheets]); // Every sheet the page lists; the list has a fixed length.

  // Once this operator's device has been scanned, its attempts stand while a
  // later route refresh or sheet close re-scans: keying the scan to the
  // schedule object made every refresh disable the completion buttons for a
  // moment, dropping a tap. A tap re-reads its visit's attempt anyway
  // (resolveTap), so a list a re-scan is about to replace never misroutes.
  const current = scan.operatorId === operatorId;
  const attempts = current ? scan.attempts : new Map();
  const serviceIds = new Set(attempts.keys());
  knownIds.current = serviceIds;

  // A tap on a visit: { kind } opens the sheet that made its saved attempt;
  // { route: true } routes the visit as usual; null opens nothing (a later
  // tap, another operator, or a saved attempt that cannot be read now).
  const resolveTap = useCallback(async (service) => {
    const seq = ++tapSeq.current;
    const tapOperator = operatorId;
    setReadNotice('');
    // Re-read at the tap: another tab or a just-closed sheet may have
    // discarded or completed the attempt since the picker was rendered.
    const result = tapOperator
      ? await getFastCompletionAttempt(service.id, tapOperator)
      : { attempt: null };
    if (seq !== tapSeq.current || operatorRef.current !== tapOperator) return null;
    // The lawn visit sheet's own attempt ('lawn_visit') included: Tech Home
    // opens that sheet too, so its saved attempt is retried here as well. So
    // is the assessment sheet's ('assessment'), to retry or discard only.
    const kind = savedCompletionKind(result.attempt, service);
    if (kind) return { kind };
    const id = String(service.id);
    // A saved attempt this device knows of that cannot be read now: a fresh
    // completion here would race the saved one (its photos and report), so
    // nothing opens until it reads. "Knows of" includes the marker kept
    // outside the store, for a reload whose first scan failed too (GitHub
    // Codex P2s on 102b99cb1b, 458cc517e5 and #5979).
    if (result.available === false
      && (service.fastCompletionRecoveryOnly || knownIds.current.has(id) || hasFastCompletionMarker(id, tapOperator))) {
      setReadNotice(SAVED_COMPLETION_READ_NOTICE);
      return null;
    }
    // The tap's own read found no saved attempt for a service the list held
    // one for (another tab discarded or finished it): the stale entry leaves
    // the list before any routing (GitHub Codex P2s on 102b99cb1b and
    // b1ebfd50ce).
    if (result.available !== false && knownIds.current.has(id)) {
      setScan((latest) => withoutAttempt(latest, id));
    }
    return service.fastCompletionRecoveryOnly ? null : { route: true };
  }, [operatorId]);

  // A tap after a failed read scans the device again.
  const rescanIfUnread = useCallback(() => {
    if (readNotice) setScanTick((tick) => tick + 1);
  }, [readNotice]);

  return {
    attempts, serviceIds, readNotice, resolveTap, rescanIfUnread,
    checkPending: !!operatorId && !current,
  };
}
