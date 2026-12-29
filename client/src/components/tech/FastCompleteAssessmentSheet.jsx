// client/src/components/tech/FastCompleteAssessmentSheet.jsx
//
// Fast Complete for the WAVES ASSESSMENT (GATE_ASSESSMENT_FAST_COMPLETE, owner
// 2026-10-09): one phone screen instead of the long full form. An assessment is
// an internal-only consultation (completion_mode 'internal_only'): the server
// forces delivery off, sends no text and no review ask, refuses products and a
// rating. So the sheet asks for what the tech has to say and nothing else:
//
//   - a talk note, with the mic (the shared VisitNote and its dictation);
//   - photos, staged on the visit by the photo manager the pest sheet opens and
//     promoted into the record by the server at completion (no body field);
//   - how it went (warm, cold or lost, and why when lost) and what is
//     recommended (the interest chips): the consultation outcome of
//     ConsultationOutcomeSheet.jsx, whose options and payload builder are
//     imported from there, never copied;
//   - an optional "Call back on" date, the office sheet's own follow-up rule
//     (followUpApplies, followUpPayload, its blank-date default);
//   - the customer's estimate, READ-ONLY: whether one exists and whether it
//     went out, and a link that opens it for staff, or "No estimate yet" and a
//     link to start one (owner 2026-10-09: the estimate sets the price). The
//     sheet prints NO amount: the stored totals are annualized accounting
//     figures, not the price a per-application or one-time-option estimate
//     states, and no one function states that price to a person. There is no
//     price field and nothing of the estimate is written into the outcome row;
//     the quote fields the row already holds ride through untouched;
//   - the $75 inspection credit toggle, only where the full form shows it.
//
// Required before Complete: a note and an outcome pick. Nothing else blocks. A visit
// marked Incomplete (owner 2026-12-23) needs the note alone and records no outcome.
//
// An admin login also gets a photo assessment (GATE_ASSESSMENT_ESTIMATE_PAGE):
// a lawn or pest one built from this visit's own photos, before Complete while
// the visit is on site or once it is saved, with a link to its review in
// Assessments, where it is checked, edited and sent. See VisitAssessment below.
//
// ONE write. The read of the visit rides the /complete body as
// `consultationOutcome` (the payload ConsultationOutcomeSheet's own
// buildOutcomePayload builds), and the server records it through recordOutcome
// inside the completion's transaction, under the visit lock it already holds
// (services/completion-consultation-outcome.js). So the read commits with the
// completion and rolls back with it: a visit rescheduled or retyped by someone
// else mid-completion leaves no outcome row behind, and every refusal (a changed
// visit, a dead status, a reassigned visit) arrives as the completion's own
// failure. The completion retries under one idempotency key, resending the SAME
// body, which records the same read again. The only separate request is the
// read of the recorded outcome that seeds the form.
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
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { isPathAdminOnly } from '../../config/adminNavigation';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useBackdate from '../../hooks/useBackdate';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import {
  INTEREST_OPTIONS, LOST_REASON_OPTIONS, OUTCOME_OPTIONS,
  buildOutcomePayload, followUpApplies, followUpPayload, formFromRow, readOnlyReason, useRecordedOutcome, validationErrorOf,
} from '../ConsultationOutcomeSheet';
import { adminEstimateHref, customerEstimateHref } from '../admin/StickyActionBar';
import { estimateLineOf } from '../../lib/assessment-fast-complete';
import { offersInspectionCredit } from '../../lib/pest-fast-complete';
import { BackdatedCloseout } from './FastCompleteWrapUp';
import VisitCapture from './VisitCapture';
import { InspectionCreditToggle, PhotoStripSection, useVisitPhotos } from './FastCompleteReport';
import {
  Chip, ChoiceSection, CompleteFooter, FastCompleteFrame, RecoveredCompletion, RecoveryOnlyView, SavedView, SheetHeader, VisitBody, VisitNote, useFastCompleteCloseGuard,
  refusalWithoutContext, submissionHolds, toggleInSet, usePhotoManager,
} from './FastCompleteParts';
import { CustomerContact } from './FastCompleteLawnSheet';
import { VisitCustomerMessages } from './CustomerMessages';
import TechServicePhotosModal from './TechServicePhotosModal';
import { ActionFeedback, Button, Field, Input, Textarea, buttonStyles, useUiDensity } from '../ui';
import '../../styles/tech-workflow.css';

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
// `incomplete`: the assessment did not happen, so there is no read and no credit to send.
export function assessmentCompletionBody({ note, offerCredit, expectedVisit, consultationOutcome, incomplete = false, backdated = false }) {
  return {
    visitOutcome: incomplete ? 'incomplete' : 'completed',
    ...(backdated ? { backfill: true } : {}),
    ...(expectedVisit && Object.keys(expectedVisit).length ? { expectedVisit } : {}),
    // Null for a consultation that already converted (won): its read stays.
    ...(consultationOutcome ? { consultationOutcome } : {}),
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

// Read-only. No input: the estimate sets the price. Everyone who can use the
// sheet sees the line; the links show only for a login that can open them, in
// a new tab so the note being typed is not lost.
function EstimateLine({ summary, service }) {
  const canOpen = useCanOpenEstimates();
  const line = estimateLineOf(summary);
  if (!line) return null;
  // Open needs the estimate's id, which only an admin's answer carries. Create
  // prefills the visit's FULL address (the sheet's own `address` is the short
  // display line, and the estimate tool looks the property up by this text).
  const href = line.kind === 'found'
    ? (line.estimateId ? adminEstimateHref(line.estimateId) : null)
    : customerEstimateHref({
      id: service?.routedCustomerId,
      name: service?.customerName,
      address: service?.fullAddress || service?.address,
      phone: service?.customerPhone,
    });
  return (
    <section className="tech-visit-card" aria-label="Estimate">
      <p className="tech-visit-muted" role="status">{line.text}</p>
      {canOpen && href && (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {line.kind === 'found' ? 'Open estimate' : 'Create estimate'}
        </a>
      )}
    </section>
  );
}

// Build assessment: before Complete while the visit is on site, so the estimate
// can carry it while Treat today is still open (owner 2026-12-22), and on the
// saved view as Send assessment. The server answers this visit's photos only
// while the switch is on, only for an assessment visit and only to an admin (a
// technician login never asks). Anything else, a failed read included, shows no
// section: it is an extra and never holds the sheet.
//
// Held above both views, so a run started before Complete is still the same run
// after it. `built` is what the visit already has, the server's list first: a
// sheet opened again offers the review, not a second paid build.
function useVisitAssessment(serviceId, request) {
  const isAdmin = useIsStaffAdmin();
  const [offer, setOffer] = useState(null);
  const [run, setRun] = useState({ state: 'idle' });
  const latest = useRef(0);
  const load = useCallback(async () => {
    if (!isAdmin) return;
    const mine = ++latest.current;
    try {
      const data = await request(`/admin/photo-assessments/visit/${encodeURIComponent(serviceId)}/photos`);
      if (mine !== latest.current || data?.enabled !== true || !Array.isArray(data.photos)) return;
      setOffer((prev) => ({ photos: data.photos, max: data.max_photos, onSite: data.on_site === true, built: mergeBuilt(data.built, prev?.built) }));
    } catch { /* the last answer stands */ }
  }, [isAdmin, serviceId, request]);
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

// Building runs the paid photo analysis, so nothing starts before the button:
// lawn or pest must be picked, and the button holds while a run is out. The
// photos are this visit's, the first five picked to begin with (the most one
// assessment reads); past that, the rest wait until one is dropped. `version`
// moves when the visit's photos change, and the list is read again.
function VisitAssessment({ title, assessment, version, beforeComplete = false }) {
  const { offer, load } = assessment;
  useEffect(() => { load(); }, [load, version]);
  if (!offer || (beforeComplete && !offer.onSite)) return null;
  return (
    <section className="tech-visit-choice-section tech-assess-send" aria-label={title}>
      <h3 className="tech-visit-section-title">{title}</h3>
      {offer.built.length > 0 && <BuiltAssessments built={offer.built} beforeComplete={beforeComplete} />}
      {!offer.built.length && !offer.photos.length && <p className="tech-visit-muted">{beforeComplete ? 'Add photos to this visit to build one.' : 'No photos on this visit.'}</p>}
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
  const { offer: { photos, max }, run, build: startBuild } = assessment;
  const [kind, setKind] = useState(null);
  // Null until the tech picks: the first photos then follow the list as it grows.
  const [chosen, setChosen] = useState(null);
  const [note, setNote] = useState('');
  const picked = photos.map((photo) => photo.id).filter((id, index) => (chosen ? chosen.includes(id) : index < max));
  const building = run.state === 'building';

  const toggle = (id) => setChosen(picked.includes(id) ? picked.filter((each) => each !== id) : [...picked, id]);
  const build = () => startBuild(kind, picked, kind === 'lawn' ? note.trim() : '');

  const missing = (!kind && 'Pick lawn or pest.') || (!picked.length && 'Pick at least one photo.') || '';
  const limitNote = picked.length >= max && picked.length < photos.length ? ` Up to ${max} photos per assessment: drop one to pick another.` : '';
  return (
    <>
      <div className="tech-visit-tile-grid tech-visit-tile-grid--2">
        {ASSESSMENT_KINDS.map(([key, label]) => (
          <Chip key={key} label={label} pressed={kind === key} onClick={() => setKind(key)} disabled={building} />
        ))}
      </div>
      <ul className="tech-assess-photos" aria-label="Photos to use">
        {photos.map((photo, index) => {
          const on = picked.includes(photo.id);
          return (
            <li key={photo.id}>
              <Button
                variant="secondary"
                className="tech-visit-action tech-assess-photo"
                aria-pressed={on}
                aria-label={photo.caption || `Photo ${index + 1}`}
                onClick={() => toggle(photo.id)}
                disabled={building || (!on && picked.length >= max)}
              >
                {photo.url ? <img src={photo.url} alt="" /> : `Photo ${index + 1}`}
              </Button>
            </li>
          );
        })}
      </ul>
      {kind === 'lawn' && (
        <Field label="What should we know? (optional)" help="The customer never sees this. The analysis uses it: sod age, recent treatments, watering.">
          <Textarea rows={2} maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} disabled={building} />
        </Field>
      )}
      <p className="tech-visit-muted" role="status">
        {building ? 'Reading the photos. This can take a minute.' : `${missing || `${picked.length} of ${photos.length} photos picked.`}${limitNote}`}
      </p>
      {run.state === 'failed' && <ActionFeedback error className="tech-visit-feedback">{run.error}</ActionFeedback>}
      <Button aria-label="Build assessment" {...actionLook(beforeComplete)} onClick={build} loading={building} disabled={Boolean(missing)}>
        Build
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
  const recorded = useRecordedOutcome(service?.id, request);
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
    // A refused or unknown completion, or a recorded read that could not be loaded
    // (the visit may have been reassigned or changed), leaves the schedule row stale.
    else onClose?.(submission.failure || recorded.error ? { refresh: true } : undefined);
  }, [done, submission.failure, recorded.error, onClose, onCompleted]);
  const { requestClose: close, frameProps } = useFastCompleteCloseGuard({
    blocked: submitting,
    skipConfirm: Boolean(done || submission.failure || recorded.error || submission.restored),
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
        fullFormOffered={!service?.recoveryOnly && !!recorded.error}
        onClose={close}
      />
      <SheetBody
        service={service}
        request={request}
        recorded={recorded}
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

function SheetBody({ service, request, recorded, submission, locked, photos, dictationPending, onDictationPending, onCompleted }) {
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
  const noContext = { loading: recorded.loading, loadError: recorded.error, blockedReason: '' };
  const refusal = refusalWithoutContext(submission, noContext);
  if (refusal) return refusal;
  if (recorded.loading) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Loading…</ActionFeedback>;
  if (recorded.error) {
    return <ActionFeedback error className="tech-visit-feedback tech-visit-loading">{`${recorded.error} — close and reopen this visit, or use Full form.`}</ActionFeedback>;
  }
  return (
    <AssessmentForm
      service={service}
      request={request}
      row={recorded.row}
      submission={submission}
      locked={locked}
      photos={photos}
      assessment={assessment}
      dictationPending={dictationPending}
      onDictationPending={onDictationPending}
    />
  );
}

// The consultation read: how it went, why when lost, what is recommended and the call-back date.
// `locksOutcome` (a won consultation) says why it cannot change.
function OutcomeSections({ form, locksOutcome, locked, followUpShown, onChange, onFollowUp }) {
  if (locksOutcome) {
    return (
      <ChoiceSection title="How did it go" columns={1}>
        <p className="tech-visit-muted" role="status">{locksOutcome}</p>
      </ChoiceSection>
    );
  }
  return (
    <>
      <ChoiceSection title="How did it go" columns={3}>
        {OUTCOME_OPTIONS.map((option) => (
          <Chip
            key={option.value}
            disabled={locked}
            label={option.label}
            pressed={form.outcome === option.value}
            onClick={() => onChange({ outcome: option.value })}
          />
        ))}
      </ChoiceSection>
      {form.outcome === 'lost' && (
        <ChoiceSection title="Why" columns={3}>
          {LOST_REASON_OPTIONS.map((option) => (
            <Chip
              key={option.value}
              disabled={locked}
              label={option.label}
              pressed={form.lostReason === option.value}
              onClick={() => onChange({ lostReason: option.value })}
            />
          ))}
        </ChoiceSection>
      )}
      <ChoiceSection title="Recommended" columns={2}>
        {INTEREST_OPTIONS.map((option) => (
          <Chip
            key={option.value}
            disabled={locked}
            label={option.label}
            pressed={form.interests.includes(option.value)}
            onClick={() => onChange({ interests: [...toggleInSet(new Set(form.interests), option.value)] })}
          />
        ))}
      </ChoiceSection>
      {followUpApplies(form.outcome) && (
        <Field label="Call back on (optional)" className="tech-visit-field">
          <Input
            className="tech-visit-control"
            type="date"
            disabled={locked}
            value={followUpShown}
            onChange={(event) => onFollowUp(event.target.value)}
          />
        </Field>
      )}
    </>
  );
}

function AssessmentForm({ service, request, row, submission, locked, photos, assessment, dictationPending, onDictationPending }) {
  // The outcome form starts from the recorded read (a tech who completes
  // again, or the office, may have recorded one already), so a soft quote or a
  // follow-up date saved earlier rides through the upsert unchanged.
  const [outcomeForm, setOutcomeForm] = useState(() => formFromRow(row));
  // The office sheet's rule: a date the tech picked is sent; an untouched one
  // rides as saved while the outcome is unchanged (followUpPayload).
  const [followUpTouched, setFollowUpTouched] = useState(false);
  const estimate = useAssessmentEstimate(service?.id, request);
  const [incomplete, setIncomplete] = useState(false);
  const [note, setNote] = useState('');
  // The credit toggle: shown exactly where the full form shows it (an
  // inspection profile, the credit lane live, the profile read answered).
  const creditShown = offersInspectionCredit(service) && service?.completionProfileLookupFailed !== true;
  const creditSent = creditShown && !incomplete;
  const [offerCredit, setOfferCredit] = useState(true);
  const backdate = useBackdate(service);
  const visitPhotos = useVisitPhotos({ serviceId: service?.id, request, version: photos.version });

  // A won consultation (the sale closed first) keeps its read: the sheet shows
  // it and writes nothing.
  const locksOutcome = readOnlyReason(row);
  const setOutcome = (patch) => setOutcomeForm((prev) => ({ ...prev, ...patch }));
  const appendNote = useCallback((text) => {
    setNote((prev) => (prev.trim() ? `${prev.trimEnd()} ${text}` : text));
  }, []);

  const missingReason = (() => {
    if (dictationPending) return 'Finish dictating before you complete.';
    if (!note.trim()) return 'Tell me about the visit.';
    return incomplete || locksOutcome ? '' : validationErrorOf(outcomeForm) || '';
  })();

  const submit = () => {
    // A held completion (a retry) resends as it is.
    if (submission.hasPendingBody()) { submission.retry(); return; }
    if (missingReason) return;
    submission.submit(
      () => assessmentCompletionBody({
        note,
        incomplete,
        backdated: backdate.on,
        offerCredit: creditSent ? offerCredit : null,
        expectedVisit: assessmentVisitIdentity(service),
        consultationOutcome: incomplete || locksOutcome ? null : buildOutcomePayload(outcomeForm, { followUpTouched, loadedRow: row }),
      }),
      incomplete ? INCOMPLETE_SUMMARY : `Assessment · ${locksOutcome ? 'won' : outcomeForm.outcome}`,
    );
  };

  const formLocked = locked || dictationPending;
  // Show the date that will be sent: a saved date the new outcome would not
  // keep is not shown as if it would be (followUpPayload decides, not a copy).
  const followUpShown = followUpTouched || followUpPayload({
    outcome: outcomeForm.outcome, followUpDate: outcomeForm.followUpDate, followUpTouched, loadedRow: row,
  }) ? outcomeForm.followUpDate : '';

  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={NO_CONTEXT} contact={<CustomerContact service={service} request={request} />}>
        <fieldset className="tech-visit-form" disabled={locked}>
          <VisitCustomerMessages serviceId={service?.id} request={request} />
          <VisitNote note={note} onChange={setNote} onDictated={appendNote} onDictationPending={onDictationPending} serviceId={service?.id} locked={locked} micInside />
          <VisitCapture service={service} request={request} work="general" onNote={appendNote} locked={formLocked} />
          <PhotoStripSection photos={visitPhotos.photos} locked={formLocked} onOpen={photos.open} />
          <ChoiceSection title="Visit" columns={2}>
            <Chip label="Completed" pressed={!incomplete} disabled={locked} onClick={() => setIncomplete(false)} />
            <Chip label="Incomplete" pressed={incomplete} disabled={locked} onClick={() => setIncomplete(true)} />
          </ChoiceSection>
          {!incomplete && (
            <OutcomeSections
              form={outcomeForm}
              locksOutcome={locksOutcome}
              locked={locked}
              followUpShown={followUpShown}
              onChange={setOutcome}
              onFollowUp={(followUpDate) => { setFollowUpTouched(true); setOutcome({ followUpDate }); }}
            />
          )}
          <VisitAssessment title="Photo assessment" assessment={assessment} version={photos.version} beforeComplete />
          <EstimateLine summary={estimate} service={service} />
          {creditSent && <InspectionCreditToggle checked={offerCredit} locked={locked} onChange={setOfferCredit} />}
          <BackdatedCloseout backdate={backdate} />
        </fieldset>
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
      </VisitBody>
      <CompleteFooter
        submission={submission}
        missingReason={missingReason}
        label={incomplete ? 'Mark visit incomplete' : 'Complete assessment'}
        onSubmit={submit}
      />
    </div>
  );
}
