// client/src/components/tech/FastCompleteAssessmentSheet.jsx
//
// Fast Complete for the WAVES ASSESSMENT (GATE_ASSESSMENT_FAST_COMPLETE, owner
// 2026-10-09): one phone screen instead of the long full form. An assessment is
// an internal-only consultation (completion_mode 'internal_only'): the server
// forces delivery off, sends no text and no review ask, refuses products and a
// rating. So the sheet asks for what the tech has to say and nothing else:
//
//   - a talk note, with the mic (the shared VisitNote and its dictation);
//   - photos, shown once, in the note's box (TechNoteBoxPhotos, as on the pest
//     sheet), staged on the visit and promoted into the record by the server at
//     completion (no body field);
//   - the customer's estimate, READ-ONLY: its status and a link that opens it, or
//     a link that starts one (owner 2026-10-09: the estimate sets the price). The
//     sheet prints NO amount: the stored totals are annualized accounting
//     figures, not the price a per-application or one-time-option estimate
//     states, and no one function states that price to a person;
//   - the $75 inspection credit toggle, only where the full form shows it.
//
// Required before Complete: a note. Nothing else blocks. How it went, what was
// recommended, a call-back date and Completed / Incomplete are not asked (owner
// 2026-12-29): the estimate says what was recommended and whether it sold, and a
// visit that did not happen is closed from Details (No-show, Cancel, No
// treatment needed).
//
// An admin login also gets a lawn photo assessment (GATE_ASSESSMENT_ESTIMATE_PAGE)
// built from this visit's own photos, before Complete while the visit is on site
// or once it is saved, with a link to its review in Assessments, where it is
// checked, edited and sent. See VisitAssessment below.
//
// Nothing about the visit is read live: the pest, lawn and tree & shrub sheets
// open their visit through a context route, and none of them takes an
// assessment (the pest recap context answers 409 not_pest_control). The visit
// identity the tech tapped (customer, property, service type, day) goes with
// the completion as `expectedVisit`, and the server compares it with the locked
// visit row, so a visit moved or retyped since the schedule loaded is refused
// (visit_identity_changed) and the tech reopens it.
//
// Admin Dispatch opens the sheet (a stop on Schedule reaches it through Dispatch's
// Complete link). Its saved attempts carry the 'assessment' tag, so the Today
// page reopens one here, too, to retry or discard it alone (`recoveryOnly`):
// no fresh form and no Full form there, since its row may hold only the id.
import React, { useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { isPathAdminOnly } from '../../config/adminNavigation';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useBackdate from '../../hooks/useBackdate';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import useWalkupSetup from '../../hooks/useWalkupSetup';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import { adminEstimateHref, customerEstimateHref } from '../admin/StickyActionBar';
import { estimateLineOf } from '../../lib/assessment-fast-complete';
import { offersInspectionCredit } from '../../lib/pest-fast-complete';
import { BackdatedCloseout } from './FastCompleteWrapUp';
import VisitCapture from './VisitCapture';
import { InspectionCreditToggle, TechNoteBoxPhotos, useVisitPhotos } from './FastCompleteReport';
import {
  CompleteFooter, FastCompleteFrame, RecoveredCompletion, RecoveryOnlyView, SavedView, SheetHeader, VisitBody, VisitNote, useFastCompleteCloseGuard,
  refusalWithoutContext, submissionHolds, usePhotoManager,
} from './FastCompleteParts';
import { CustomerContact } from './FastCompleteLawnSheet';
import { VisitCustomerMessages } from './CustomerMessages';
import TechServicePhotosModal from './TechServicePhotosModal';
import { ActionFeedback, Button, buttonStyles, useUiDensity } from '../ui';
import '../../styles/tech-workflow.css';
import { useDraftState } from '../../hooks/useSheetDraft';
import { SheetEditedContext } from './FastCompleteHeaderParts';
import { useStopPart } from './useStopPart';

// The visit the tech tapped, in the keys the server compares under its row
// lock (pest-recap.js recapVisitIdentityChanged). A key the row does not carry
// is left out, so nothing is compared that the sheet never saw; the address is
// left out too, since the schedule row holds it only as one line of text.
export function assessmentVisitIdentity(service) {
  const identity = {
    customerId: service?.routedCustomerId || undefined,
    propertyId: service?.routedPropertyId,
    serviceType: service?.routedServiceType || undefined,
    scheduledDate: service?.routedScheduledDate || undefined,
  };
  return recapVisitIdentity(identity);
}

// The complete body: what the tech said and nothing the assessment cannot take.
// `offerCredit` is null when the toggle is not shown, and then the field is not
// sent at all (the server's default-on applies, as for a hidden toggle on the
// full form), so a value the tech never saw is never sent.
export function assessmentCompletionBody({ note, offerCredit, expectedVisit, backdated = false }) {
  return {
    visitOutcome: 'completed',
    ...(backdated ? { backfill: true } : {}),
    ...(expectedVisit && Object.keys(expectedVisit).length ? { expectedVisit } : {}),
    technicianNotes: String(note || '').trim(),
    ...(offerCredit === true || offerCredit === false ? { offerInspectionCredit: offerCredit } : {}),
    sendCompletionSms: false,
    requestReview: false,
  };
}

// The estimate that belongs to this assessment, read for display. A read that
// fails or answers nothing shows nothing: the estimate line is a convenience
// and never blocks the sheet. Both links open a new tab, so the read runs again
// when this tab is shown or focused again (useVisiblePageRefresh: one request
// in flight, none while offline or hidden). It holds only the summary; nothing
// the tech typed is touched. A response that is not the newest request's, or
// that lands after unmount, is dropped; a failed refresh keeps the last answer.
export function useAssessmentEstimate(serviceId, request) {
  const [summary, setSummary] = useState(null);
  const latest = useRef(0);
  const load = useCallback(async ({ keepOnError = false } = {}) => {
    const mine = ++latest.current;
    try {
      const data = await request(`/admin/consultations/${encodeURIComponent(serviceId)}/estimate`);
      if (mine === latest.current) setSummary(data?.estimate || null);
    } catch {
      if (mine === latest.current && !keepOnError) setSummary(null);
    }
  }, [serviceId, request]);
  useEffect(() => {
    setSummary(null);
    load();
    // Unmount, or another visit: no later answer of this one may land.
    return () => { latest.current += 1; };
  }, [load]);
  useVisiblePageRefresh(() => load({ keepOnError: true }), { intervalMs: 0 });
  return summary;
}

// Whether this login can reach the staff Estimates page: the admin shell's own
// deep-link rule (AdminLayoutV2: the SERVER-returned role it hands down through
// its Outlet context, and isPathAdminOnly). A technician is redirected off
// /admin/estimates and its APIs require admin, so a link there would only
// bounce. An unknown role gets no link.
const ESTIMATES_PATH = '/admin/estimates';
export function useCanOpenEstimates() {
  const role = useOutletContext()?.user?.role;
  return role === 'admin' || (Boolean(role) && !isPathAdminOnly(ESTIMATES_PATH));
}

// Where the button goes. The office opens its Estimates page: Open needs the
// estimate's id, and Create prefills the visit's FULL address (the sheet's own
// `address` is the short display line, and the estimate tool looks the property
// up by this text). A technician who may make estimates opens the same builder
// for this visit's own client (owner 2026-12-30); the server checks their route.
function estimateHref({ line, service, office, field }) {
  const found = line.kind === 'found';
  if (found && !line.estimateId) return null;
  if (office) {
    return found ? adminEstimateHref(line.estimateId) : customerEstimateHref({
      id: service?.routedCustomerId,
      name: service?.customerName,
      address: service?.fullAddress || service?.address,
      phone: service?.customerPhone,
    });
  }
  if (!field) return null;
  return `/admin/walkup-estimate/${found ? `estimate-${line.estimateId}` : `visit-${service?.id}`}`;
}

// Read-only. No input: the estimate sets the price. Everyone who can use the
// sheet sees the line; the links show only for a login that can open them, in
// a new tab so the note being typed is not lost.
function EstimateLine({ summary, service }) {
  const office = useCanOpenEstimates();
  const role = useOutletContext()?.user?.role;
  const field = useWalkupSetup(role === 'technician')?.enabled === true;
  const density = useUiDensity();
  const line = estimateLineOf(summary);
  if (!line) return null;
  const href = estimateHref({ line, service, office, field });
  const link = href && (
    <a className={buttonStyles({ density, variant: 'secondary', className: 'tech-visit-action tech-visit-wide' })} href={href} target="_blank" rel="noopener noreferrer">
      {line.kind === 'found' ? 'Open estimate' : 'Create estimate'}
    </a>
  );
  return (
    <section className="tech-visit-choice-section tech-assess-estimate" aria-label="Estimate">
      {(summary.state !== 'none' || !link) && <p className="tech-visit-muted" role="status">{line.text}</p>}
      {link}
    </section>
  );
}

// Build assessment: before Complete while the visit is on site, so the estimate
// can carry it while Treat today is still open (owner 2026-12-22), and on the
// saved view as Send assessment. The server answers this visit's photos only
// while the switch is on, only for an assessment visit and, to a technician, only
// for their own. Anything else, a failed read included, shows no
// section: it is an extra and never holds the sheet.
//
// Held above both views, so a run started before Complete is still the same run
// after it. `built` is what the visit already has, the server's list first: a
// sheet opened again offers the review, not a second paid build.
export function useVisitAssessment(serviceId, request) {
  const [offer, setOffer] = useState(null);
  const [run, setRun] = useState({ state: 'idle' });
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const data = await request(`/admin/photo-assessments/visit/${encodeURIComponent(serviceId)}/photos`);
      if (mine !== latest.current || data?.enabled !== true || !Array.isArray(data.photos)) return;
      setOffer((prev) => ({ photos: data.photos, max: data.max_photos, onSite: data.on_site === true, built: mergeBuilt(data.built, prev?.built) }));
    } catch { /* the last answer stands */ }
  }, [serviceId, request]);
  const build = async (kind, photoIds, note) => {
    setRun({ state: 'building' });
    try {
      const created = await request(`/admin/photo-assessments/${kind}`, {
        method: 'POST',
        body: JSON.stringify({ visit_photos: { scheduled_service_id: serviceId, photo_ids: photoIds }, ...(note ? { note } : {}) }),
      });
      setOffer((prev) => ({ ...prev, built: mergeBuilt([{ type: created.type, id: created.id }], prev.built) }));
      setRun({ state: 'idle' });
    } catch (err) {
      setRun({ state: 'failed', error: buildFailureText(err) });
    }
  };
  return { offer, run, load, build };
}

function mergeBuilt(first, rest) {
  const all = [...(Array.isArray(first) ? first : []), ...(rest || [])];
  return all.filter((each, index) => all.findIndex((other) => other.id === each.id) === index);
}

const ASSESSMENT_KINDS = [['lawn', 'Lawn'], ['pest', 'Pest']];

// A refusal built nothing and says why in the server's own words: a 4xx, or
// the server's own 503 with its reason (a photo it could not read, an analysis
// that failed). Anything else may still have built the assessment, because the
// analysis outlasts a dropped connection and an edge timeout on a long run, and
// a server error can land after the row is written. Building again would run,
// and pay for, a second one, so the sheet says to look first.
function buildFailureText(err) {
  const refused = err?.status >= 400 && err.status < 500;
  if (refused || (err?.status === 503 && err.details?.error)) return err.message;
  return 'Could not confirm the build. The assessment may still have been built: check Assessments before building again.';
}

// Building runs the paid photo analysis, so nothing starts before the button, and
// the button holds while a run is out. It reads this visit's photos, the first
// ones when there are more than one assessment takes. `version` moves when the
// visit's photos change, and the list is read again.
export function VisitAssessment({ title, assessment, version, beforeComplete = false }) {
  const { offer, load } = assessment;
  useEffect(() => { load(); }, [load, version]);
  if (!offer || (beforeComplete && (!offer.onSite || !(offer.photos.length || offer.built.length)))) return null;
  return (
    <section className="tech-visit-choice-section tech-assess-send" aria-label={title}>
      {offer.built.length > 0 && <BuiltAssessments built={offer.built} beforeComplete={beforeComplete} />}
      {!offer.built.length && !offer.photos.length && <p className="tech-visit-muted">No photos on this visit.</p>}
      {!offer.built.length && offer.photos.length > 0 && <BuildAssessmentForm assessment={assessment} beforeComplete={beforeComplete} />}
    </section>
  );
}

// Before Complete, Complete stays the one main button.
const actionLook = (beforeComplete) => ({
  variant: beforeComplete ? 'secondary' : 'primary',
  className: `tech-visit-action tech-visit-wide${beforeComplete ? '' : ' tech-visit-complete'}`,
});

// Before Complete the review opens in a new tab: the note being typed is not lost.
function BuiltAssessments({ built, beforeComplete }) {
  const density = useUiDensity();
  const names = ASSESSMENT_KINDS.filter(([key]) => built.some(({ type }) => type === key)).map(([, name]) => name).join(' and ');
  const label = beforeComplete ? 'Review assessment' : 'Review and send';
  return (
    <>
      <p className="tech-visit-muted" role="status">{beforeComplete ? `${names} assessment ready. It can go out with the estimate.` : 'Assessment ready.'}</p>
      {built.map(({ type, id }) => (
        <Link
          key={id}
          className={buttonStyles({ density, ...actionLook(beforeComplete) })}
          to={`/admin/lawn-assessments?open=${type}:${id}`}
          {...(beforeComplete ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
        >
          {built.length > 1 ? `${label} (${type})` : label}
        </Link>
      ))}
    </>
  );
}

function BuildAssessmentForm({ assessment, beforeComplete }) {
  const { offer: { photos, max }, run, build } = assessment;
  const used = photos.slice(0, max).map((photo) => photo.id);
  const building = run.state === 'building';
  const status = (building && 'Reading the photos. This can take a minute.')
    || (photos.length > max && `Uses the first ${max} of ${photos.length} photos.`);
  return (
    <>
      {status && <p className="tech-visit-muted" role="status">{status}</p>}
      {run.state === 'failed' && <ActionFeedback error className="tech-visit-feedback">{run.error}</ActionFeedback>}
      <Button {...actionLook(beforeComplete)} onClick={() => build('lawn', used)} loading={building}>
        Build lawn assessment
      </Button>
    </>
  );
}

// The assessment reads no visit context: the contact block shows the schedule row's.
const NO_CONTEXT = {};

// The saved attempt's own words, so a retried or recovered one is still named for what it was.
const INCOMPLETE_SUMMARY = 'Assessment · incomplete';
function sheetTitle(done) {
  if (!done) return 'Complete assessment';
  return done.summary === INCOMPLETE_SUMMARY ? 'Visit marked incomplete' : 'Assessment complete';
}

export default function FastCompleteAssessmentSheet({ service, request, operatorId, onClose, onCompleted, onFullForm, onViewDetails, suspended = false }) {
  const isMobile = useIsMobile();
  const closeRef = useRef(null);
  const dialogRef = useModalFocus(!suspended, () => closeRef.current?.());
  useLockBodyScroll(true);
  const titleId = useId();
  const base = `/admin/dispatch/${service?.id}`;
  // The tag tells this sheet's saved attempt apart (useSavedFastCompletions).
  const submission = useFastCompleteSubmit({ base, request, serviceId: service?.id, operatorId, sheet: 'assessment' });
  const { submitting, done } = submission;
  const photoManager = usePhotoManager(service);
  // A recorded dictation clip still being taken or transcribed: the full form
  // carries nothing over, so Full form waits for it, like Complete.
  const [dictationPending, setDictationPending] = useState(false);

  const performClose = useCallback(() => {
    // The completion response rides along: admin Dispatch reads it for its bookkeeping.
    if (done) onCompleted?.(done.response || null);
    // A refused or unknown completion leaves the schedule row stale.
    else onClose?.(submission.failure ? { refresh: true } : undefined);
  }, [done, submission.failure, onClose, onCompleted]);
  const { requestClose: close, frameProps } = useFastCompleteCloseGuard({
    blocked: submitting,
    skipConfirm: Boolean(done || submission.failure || submission.restored),
    onClose: performClose,
  });
  closeRef.current = close;
  // Nothing is editable while a save is in flight, unresolved or refused for
  // good; the full form cannot resume a /complete attempt.
  const locked = submissionHolds(submission);

  return (
    <FastCompleteFrame
      suspended={suspended}
      details={{ open: done ? undefined : onViewDetails, disabled: locked || dictationPending }}
      isMobile={isMobile}
      dialogRef={dialogRef}
      titleId={titleId}
      onDismiss={close}
      hiddenProps={photoManager.hiddenProps}
      {...frameProps}
      draft={{ service, operatorId, submission }}
      overlay={photoManager.isOpen && (
        <TechServicePhotosModal serviceId={service?.id} customerName={service?.customerName} onClose={photoManager.close} />
      )}
    >
      <SheetHeader
        bodyContact
        titleId={titleId}
        title={sheetTitle(done)}
        service={service}
        visit={null}
        done={!!done}
        locked={locked}
        dictationPending={dictationPending}
        submitting={submitting}
        onFullForm={onFullForm}
        fullFormOffered={false}
        onClose={close}
      />
      <SheetBody
        service={service}
        request={request}
        submission={submission}
        locked={locked}
        photos={photoManager}
        dictationPending={dictationPending}
        onDictationPending={setDictationPending}
        onCompleted={onCompleted}
      />
    </FastCompleteFrame>
  );
}

function SheetBody({ service, request, submission, locked, photos, dictationPending, onDictationPending, onCompleted }) {
  const assessment = useVisitAssessment(service?.id, request);
  if (submission.done) {
    return (
      <SavedView stay reviewCode={false} service={service} notice={submission.done.notice} response={submission.done.response} onCompleted={() => onCompleted?.(submission.done.response || null)}>
        <VisitAssessment title="Send assessment" assessment={assessment} />
      </SavedView>
    );
  }
  if (submission.recovering) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Checking for an unfinished completion…</ActionFeedback>;
  if (submission.restored) return <RecoveredCompletion submission={submission} />;
  if (service.recoveryOnly) return <RecoveryOnlyView submission={submission} />;
  const refusal = refusalWithoutContext(submission, { loading: false, loadError: '', blockedReason: '' });
  if (refusal) return refusal;
  return (
    <AssessmentForm
      service={service}
      request={request}
      submission={submission}
      locked={locked}
      photos={photos}
      assessment={assessment}
      dictationPending={dictationPending}
      onDictationPending={onDictationPending}
    />
  );
}

// What was done on a stop's page for this visit, kept with its draft. Photos count once one was added or taken off after Add a photo
// was tapped: the ones already on the visit are known only once a read of them lands.
function useTouched({ photos: { length: count }, read, failed }) {
  const sheetEdited = useContext(SheetEditedContext);
  const [worked, setWorked] = useDraftState('worked', false);
  const [before, setBefore] = useDraftState('photosBefore', null);
  const touch = useCallback(() => { sheetEdited(); setWorked(true); }, [sheetEdited, setWorked]);
  return { touched: worked || (read && before !== null && count !== before), touch, ready: read || failed, adding: () => { if (read) setBefore((prev) => prev ?? count); } };
}

/** `stop`: this visit is one page of a stop's sheet (FastCompleteAssessmentStopPage.jsx), which has the note, the closeout and the button. */
export function AssessmentForm({ stop, service, request, submission, locked, photos, assessment, dictationPending, onDictationPending }) {
  const serviceId = service?.id;
  const estimate = useAssessmentEstimate(serviceId, request);
  const [note, setNote] = useDraftState('note', '');
  // The credit toggle: shown exactly where the full form shows it (an
  // inspection profile, the credit lane live, the profile read answered).
  const creditShown = offersInspectionCredit(service) && service?.completionProfileLookupFailed !== true;
  const [offerCredit, setOfferCredit] = useDraftState('credit', true);
  const backdate = useBackdate(service);
  const [photoReloads, setPhotoReloads] = useState(0);
  const [photoHold, setPhotoHold] = useState('');
  const version = photos.version + photoReloads;
  const visitPhotos = useVisitPhotos({ serviceId, request, version, keepOnFailure: true });
  const reloadPhotos = useCallback(() => setPhotoReloads((count) => count + 1), []);
  const ownNote = useCallback((text) => setNote((prev) => (prev.trim() ? `${prev.trimEnd()} ${text}` : text)), []);
  const appendNote = stop?.onNote || ownNote;
  const { touched, touch, ready, adding } = useTouched(visitPhotos);

  const missingReason = [
    dictationPending && 'Finish dictating before you complete.',
    photoHold,
    !note.trim() && 'Tell me about the visit.',
  ].find(Boolean) || '';

  const buildBody = () => assessmentCompletionBody({
    note, backdated: backdate.on, offerCredit: creditShown ? offerCredit : null, expectedVisit: assessmentVisitIdentity(service),
  });
  const submit = () => {
    // A held completion (a retry) resends as it is.
    if (submission.hasPendingBody()) { submission.retry(); return; }
    if (missingReason) return;
    submission.submit(buildBody, 'Assessment');
  };

  const formLocked = locked || dictationPending;
  const notePhotos = (
    <TechNoteBoxPhotos
      serviceId={serviceId} request={request} photos={visitPhotos.photos} disabled={formLocked} readFailed={visitPhotos.failed}
      onUpdate={visitPhotos.update} onChanged={stop ? () => { touch(); reloadPhotos(); } : reloadPhotos} onRetry={reloadPhotos} onHold={setPhotoHold}
    />
  );
  const rest = (held) => (
    <>
      <VisitAssessment title="Photo assessment" assessment={held} version={version} beforeComplete />
      <EstimateLine summary={estimate} service={service} />
      {creditShown && <InspectionCreditToggle checked={offerCredit} locked={locked} onChange={setOfferCredit} />}
    </>
  );
  const setForm = useCallback((update) => setNote((prev) => update({ note: prev }).note), []);
  useStopPart(stop, { missing: missingReason, touched: touched || !offerCredit, barAction: null, buildBody, setForm });
  if (stop) {
    return (
      <fieldset className="tech-visit-form" disabled={locked}>
        <section className="tech-visit-choice-section" aria-label="Photos">
          <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" disabled={[formLocked, !ready].some(Boolean)} onClick={() => { adding(); photos.open(); }}>Add a photo</Button>
          {notePhotos}
        </section>
        <SheetEditedContext.Provider value={touch}>
          <VisitCapture service={service} request={request} work="general" onNote={appendNote} locked={formLocked} withClip={false} />
        </SheetEditedContext.Provider>
        {rest({ ...assessment, build: (...of) => { touch(); return assessment.build(...of); } })}
      </fieldset>
    );
  }
  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={NO_CONTEXT} contact={<CustomerContact service={service} request={request} />}>
        <fieldset className="tech-visit-form" disabled={locked}>
          <VisitCustomerMessages serviceId={serviceId} request={request} />
          <VisitNote
            note={note} onChange={setNote} onDictated={appendNote} onDictationPending={onDictationPending} serviceId={serviceId}
            locked={locked || !!photoHold} micInside addPhoto={{ onAdd: photos.open, disabled: formLocked }} placeholder="What did you find?"
          >
            {notePhotos}
          </VisitNote>
          <VisitCapture service={service} request={request} work="general" onNote={appendNote} locked={formLocked} />
          {rest(assessment)}
          <BackdatedCloseout backdate={backdate} />
        </fieldset>
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
      </VisitBody>
      <CompleteFooter submission={submission} missingReason={missingReason} label="Complete assessment" onSubmit={submit} />
    </div>
  );
}
