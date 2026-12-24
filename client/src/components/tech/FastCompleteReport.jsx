// client/src/components/tech/FastCompleteReport.jsx
//
// The Fast Complete report flow's own pieces (GATE_FAST_COMPLETE_REPORT,
// owner "ok go" 2026-10-01 on the talk / generate / trace / send mockup):
// the customer-home choice, the 1–5 pest activity tracker, the photo strip,
// the promise check, the report the customer will see (read, edit, write
// again), what was heard from the technician's note, and the spray trace.
// FastCompleteSheet.jsx composes them with the products and the /complete
// submit it shares with the re-service sheet.
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  PROMISE_MARKS, STILL_LEFT_MAX, currentMark, promiseCountLabel, promiseSourceLabel, toggledMarks,
} from '../schedule/PromiseCheck';
import { Chip, ChoiceSection } from './FastCompleteParts';
import { blogPostPath, useBlogPostSearch } from '../schedule/BlogPostPicker';
import MobilePaymentSheet from '../schedule/MobilePaymentSheet';
import { ActionFeedback, Button, Field, Input, Textarea, cn } from '../ui';
import { WavesFace } from '../WavesIcons';
import OptionalOutlineReuseBanner from './OptionalOutlineReuseBanner';
import NoteBoxPhotos from '../schedule/NoteBoxPhotos';
import { reconcileDependentFindingSelections, specialtyCompletedWorkWithoutAction, specialtyFindingActionConflict } from '../../lib/service-completion-presets';
import { rodentTrapCountOutWarning, typedFieldLabel, typedFieldRequiredNow } from '../../lib/typed-findings-rules';
import { formatETDateOnly } from '../../lib/timezone';
import '../../styles/tech-workflow.css';

// The full form's own three customer choices (its fourth, "Customer had
// specific concern", stays on the full form). The writer reads the full
// form's wording; the tiles say it shorter. Owner 2026-10-04 (replaces
// 2026-10-01): "home — spoke with them" is picked every time the sheet opens.
export const CUSTOMER_HOME_CHOICES = [
  { value: 'tech_home_spoke_with_them', label: 'Home — spoke with them', writerLabel: 'Customer home — spoke with them' },
  { value: 'tech_home_no_answer', label: "Home — didn't speak with them", writerLabel: "Customer home — didn't speak with them" },
  { value: 'not_home_full_access', label: 'Not home — full access', writerLabel: 'Customer not home — full access' },
  { value: 'not_home_partial_access', label: 'Not home — partial access', writerLabel: 'Customer not home — partial access' },
];
const AGENT_CUSTOMER_HOME_CHOICE = {
  value: 'met_agent_property_manager',
  label: 'Met agent / property manager',
  writerLabel: 'Met agent or property manager',
};
const ALL_CUSTOMER_HOME_CHOICES = [...CUSTOMER_HOME_CHOICES, AGENT_CUSTOMER_HOME_CHOICE];
export const DEFAULT_CUSTOMER_HOME = 'tech_home_spoke_with_them';
export const customerHomeWriterLabel = (value) => ALL_CUSTOMER_HOME_CHOICES.find((choice) => choice.value === value)?.writerLabel || '';

export function CustomerHomeSection({ value, locked, onChange, title = 'Customer', includeAgentChoice = false }) {
  const choices = includeAgentChoice || value === AGENT_CUSTOMER_HOME_CHOICE.value
    ? ALL_CUSTOMER_HOME_CHOICES
    : CUSTOMER_HOME_CHOICES;
  return (
    <ChoiceSection title={title} columns={1}>
      {choices.map((choice) => (
        <Chip disabled={locked} key={choice.value} label={choice.label} pressed={value === choice.value} onClick={() => onChange(choice.value)} />
      ))}
    </ChoiceSection>
  );
}

// The visit's photos (staged against the visit by the photo manager), read
// again each time the manager closes. Their captions go to the report
// writer, so the report waits for the first read (`loaded`); a failed read
// counts as no photos, never a hold.
// With the photos in the note's box (`keepOnFailure`), a failed read is no
// confirmed answer: `failed` holds the report until a read lands, the first
// read too (codex local r2 and the pre-push P1 after it on #5624: a photo
// the manager added, or one already on the visit, must reach the report),
// and the photos last read stay on screen, so a dropped connection never
// empties the box under an open description (codex local r1). The sheet
// mounts once per visit, so the photos kept are always this visit's. `update` applies a change the server already took (a
// description saved, a photo removed) to the photos at once (pre-push P1).
export function useVisitPhotos({ serviceId, request, version, keepOnFailure = false }) {
  const [state, setState] = useState({ photos: [], loaded: false, failed: false, read: false });
  // Only the latest read may land: a read still in flight when the manager
  // closes must not overwrite the refreshed one.
  const readSequence = useRef(0);
  useEffect(() => {
    const sequence = ++readSequence.current;
    // Every read is pending until it lands: a photo added in the manager
    // must reach the report's freshness check before anything is sent.
    setState((prev) => (prev.loaded ? { ...prev, loaded: false } : prev));
    request(`/tech/services/${serviceId}/photos`)
      .then((data) => {
        if (sequence !== readSequence.current) return;
        // A reply with no photo list (an unreadable body answers {}) is no
        // answer either, in the note's box (codex local r4 on #5624).
        if (keepOnFailure && !Array.isArray(data?.photos)) {
          setState((prev) => ({ ...prev, loaded: true, failed: true }));
          return;
        }
        setState({ photos: Array.isArray(data?.photos) ? data.photos : [], loaded: true, failed: false, read: true });
      })
      // The photo manager reports its own errors. Outside the note's box a failed read holds nothing, but it is no
      // answer either: `read` false says so, and the report body then leaves photoCaptionsSeen out (an empty list
      // would refuse the send if saved photos carry descriptions).
      .catch(() => {
        if (sequence !== readSequence.current) return;
        setState((prev) => (keepOnFailure
          ? { ...prev, loaded: true, failed: true }
          : { photos: [], loaded: true, failed: false, read: false }));
      });
    return () => { readSequence.current += 1; };
  }, [request, serviceId, version, keepOnFailure]);
  const update = useCallback((change) => setState((prev) => ({ ...prev, photos: change(prev.photos) })), []);
  return { ...state, update };
}

// What the writer is told about the photos, as the full form sends it: up to
// ten captions, 200 characters each.
export function photoCaptionsOf(photos) {
  return (Array.isArray(photos) ? photos : [])
    .map((photo) => String(photo?.caption || '').trim())
    .filter(Boolean)
    .slice(0, 10)
    .map((caption) => caption.slice(0, 200));
}

const PHOTO_STRIP_COUNT = 4;

export function PhotoStripSection({ photos, locked, onOpen, quiet = false }) {
  const count = photos.length;
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Photos</h3>
        {(count > 0 || !quiet) && <span className="tech-visit-muted">{count ? `${count} added` : 'Optional'}</span>}
      </div>
      {count > 0 && (
        <ul className="tech-report-photo-strip" aria-label="Photos added">
          {photos.slice(0, PHOTO_STRIP_COUNT).map((photo) => (
            <li key={photo.id || photo.s3_key || photo.url} className="tech-report-photo">
              {photo.url ? <img src={photo.url} alt={photo.caption || 'Visit photo'} /> : null}
              {photo.caption ? <span className="tech-report-photo-caption">{photo.caption}</span> : null}
            </li>
          ))}
        </ul>
      )}
      <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" onClick={onOpen} disabled={locked}>
        Photos
      </Button>
    </section>
  );
}

// Photos in the note's box (GATE_NOTE_BOX_PHOTOS, owner "ok go" 2026-10-02
// on the Fast Complete mockup v8, call 10): the visit's photos sit in the
// note's box, each with its description, through the office form's own
// NoteBoxPhotos. These photos are already staged on the visit (the photo
// manager adds them), so a description is saved and a photo removed on the
// server (PATCH / DELETE /tech/services/:id/photos/:photoId) and then read
// again; a removal asks first, as the file is deleted for good. `onHold`
// tells the sheet what holds the report meanwhile: an open description, a
// change being saved, or a removal waiting for its answer.
const NOTE_PHOTO_PALETTE = {
  text: 'var(--tech-text)', muted: 'var(--tech-muted)', border: 'var(--tech-border)', card: 'var(--tech-card)', danger: '#a32d2d', onDanger: '#fff',
};
const NOTE_PHOTO_ERRORS = {
  photo_caption_banned_copy: 'That description has wording we can’t put on a customer’s report. Describe the photo in other words.',
  visit_completed: 'This visit is completed; its photos are on the report.',
  photo_not_found: 'That photo is no longer on this visit.',
};

async function applyBlankAiCaptions({ serviceId, request, staged, captions, onUpdate }) {
  let changed = false;
  for (let i = 0; i < staged.length; i += 1) {
    const photo = staged[i];
    const aiCaption = String(captions[i] || '').trim();
    if (!aiCaption || String(photo.caption || '').trim()) continue;
    try {
      const saved = await request(`/tech/services/${serviceId}/photos/${photo.id}`, {
        method: 'PATCH', body: JSON.stringify({ caption: aiCaption, ifEmpty: true }),
      });
      const nextCaption = saved?.photo && 'caption' in saved.photo ? saved.photo.caption : aiCaption;
      onUpdate((list) => list.map((each) => (each.id === photo.id && !String(each.caption || '').trim() ? { ...each, caption: nextCaption } : each)));
      if (!saved?.skipped) changed = true;
    } catch { /* manual edit remains available */ }
  }
  return changed;
}

function useStagedPhotoAiDraft({ serviceId, request, photos, enabled, onUpdate, onChanged }) {
  const [describing, setDescribing] = useState(false);
  const [describeError, setDescribeError] = useState('');
  const inFlightRef = useRef(false);

  const runDescribe = useCallback(async (targetPhotos) => {
    const staged = (Array.isArray(targetPhotos) ? targetPhotos : []).filter((p) => p?.id && !String(p.caption || '').trim()).slice(0, 10);
    if (!staged.length || inFlightRef.current) return;
    inFlightRef.current = true;
    setDescribing(true);
    setDescribeError('');
    try {
      const answer = await request(`/admin/dispatch/${serviceId}/photo-analysis/draft`, {
        method: 'POST', body: JSON.stringify({ photoIds: staged.map((p) => p.id) }),
      });
      const captions = Array.isArray(answer?.captions) ? answer.captions : [];
      if (await applyBlankAiCaptions({ serviceId, request, staged, captions, onUpdate })) onChanged?.();
    } catch {
      setDescribeError('Photo AI unavailable — type captions manually below each photo.');
    } finally {
      inFlightRef.current = false;
      setDescribing(false);
    }
  }, [serviceId, request, onUpdate, onChanged]);

  return { describing, describeError, onDescribeWithAi: enabled ? () => runDescribe(photos) : undefined };
}

function noteBoxPhotoHold({ saving, aiDescribing, describing, removing }) {
  if (saving) return 'Saving the photo change…';
  if (aiDescribing) return 'Describing photos with AI…';
  if (describing) return 'Save or cancel the photo description first.';
  if (removing) return 'Remove the photo or keep it first.';
  return '';
}

function adjustPhotoSavingCount(prev, photoId, delta) {
  const key = String(photoId);
  const nextCount = (prev[key] || 0) + delta;
  const next = { ...prev };
  if (nextCount > 0) next[key] = nextCount;
  else delete next[key];
  return next;
}

function TechNoteBoxPhotoFooter({ readFailed, removing, error, disabled, onRetry, onConfirmRemove, onKeep }) {
  if (!removing && !error && !readFailed) return null;
  return (
    <div className="tech-note-photo-after">
      {readFailed && (
        <div className="tech-note-photo-confirm">
          <ActionFeedback error className="tech-visit-feedback">Couldn’t read the visit’s photos. Check the connection.</ActionFeedback>
          <div className="tech-note-photo-confirm-actions">
            <Button type="button" variant="secondary" className="tech-visit-action" onClick={onRetry} disabled={disabled}>Retry</Button>
          </div>
        </div>
      )}
      {removing && (
        <div className="tech-note-photo-confirm" role="group" aria-label="Remove photo">
          <p className="tech-visit-muted">Remove this photo? It’s deleted from the visit for good.</p>
          <div className="tech-note-photo-confirm-actions">
            <Button type="button" variant="secondary" className="tech-visit-action" onClick={onConfirmRemove}>
              Remove
            </Button>
            <Button type="button" variant="secondary" className="tech-visit-action" onClick={onKeep}>Keep</Button>
          </div>
        </div>
      )}
      {error && <ActionFeedback error className="tech-visit-feedback">{error}</ActionFeedback>}
    </div>
  );
}

export function TechNoteBoxPhotos({
  serviceId, request, photos, disabled, readFailed, onAdd, onUpdate, onChanged, onRetry, onHold,
  nudgeText = null, captionPresets = [], inlineCaptions,
}) {
  const [describing, setDescribing] = useState(false);
  const [savingCounts, setSavingCounts] = useState({});
  const [deleting, setDeleting] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [error, setError] = useState('');
  const aiDraft = useStagedPhotoAiDraft({ serviceId, request, photos, enabled: Boolean(inlineCaptions), onUpdate, onChanged });
  const anySaving = deleting || Object.keys(savingCounts).length > 0;
  const globalBusy = disabled || deleting || aiDraft.describing || (!inlineCaptions && anySaving);
  const hold = noteBoxPhotoHold({ saving: anySaving, aiDescribing: aiDraft.describing, describing, removing });
  useEffect(() => { onHold(hold); }, [hold, onHold]);
  useEffect(() => () => onHold(''), [onHold]);
  const change = async (photo, options, applied) => {
    if (!photo?.id) return false;
    const isDelete = options?.method === 'DELETE';
    if (isDelete) setDeleting(true);
    else setSavingCounts((prev) => adjustPhotoSavingCount(prev, photo.id, 1));
    setError('');
    try {
      const answer = await request(`/tech/services/${serviceId}/photos/${photo.id}`, options);
      onUpdate((list) => applied(list, answer));
      return true;
    } catch (err) {
      setError(NOTE_PHOTO_ERRORS[err?.code] || 'Couldn’t save the photo change. Try again.');
      return false;
    } finally {
      if (isDelete) setDeleting(false);
      else setSavingCounts((prev) => adjustPhotoSavingCount(prev, photo.id, -1));
      onChanged();
    }
  };
  return (
    <>
      <NoteBoxPhotos
        photos={photos} max={10} inlineCaptions={Boolean(inlineCaptions)} disabled={globalBusy || !!removing}
        savingKeys={inlineCaptions ? savingCounts : null} palette={NOTE_PHOTO_PALETTE}
        dictationServiceId={serviceId} addLockedWhileEditing onAdd={onAdd} onEditingChange={setDescribing}
        onDescribeWithAi={aiDraft.onDescribeWithAi} describing={aiDraft.describing} describeError={aiDraft.describeError}
        nudgeText={nudgeText} captionPresets={captionPresets}
        onCaption={(index, caption) => {
          const photo = photos[index];
          return change(photo, { method: 'PATCH', body: JSON.stringify({ caption }) }, (list, answer) => list.map((each) => (
            each.id === photo?.id
              ? { ...each, caption: answer?.photo && 'caption' in answer.photo ? answer.photo.caption : caption }
              : each
          )));
        }}
        onRemove={(index) => { setError(''); setRemoving(photos[index] || null); }}
      />
      <TechNoteBoxPhotoFooter
        readFailed={readFailed}
        removing={removing}
        error={error}
        disabled={disabled}
        onRetry={onRetry}
        onKeep={() => setRemoving(null)}
        onConfirmRemove={() => {
          const photo = removing;
          setRemoving(null);
          change(photo, { method: 'DELETE' }, (list) => list.filter((each) => each.id !== photo.id));
        }}
      />
    </>
  );
}

// The promise check (GET /admin/dispatch/:id/promises): the customer's open
// promises a visit can keep, each marked Done, Partly or Not yet, or left
// blank. `available` is false while the report writer's rules are off or the
// visit is out of their scope, and on any failed read: the sheet then
// completes without the check, as the full form does.
// loaded: the first read has answered (a failed read too: the check fails
// open), so the report is never written before the list could show.
export function useVisitPromises({ base, request }) {
  const [state, setState] = useState({ available: false, promises: [], total: 0, version: 0, loaded: false });
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => request(`${base}/promises`))
      .then((data) => {
        if (cancelled) return;
        setState((prev) => (data?.available === true
          ? { available: true, promises: Array.isArray(data.promises) ? data.promises : [], total: Number(data.total) || 0, version: prev.version + 1, loaded: true }
          : { available: false, promises: [], total: 0, version: prev.version + 1, loaded: true }));
      })
      .catch(() => {
        if (!cancelled) setState((prev) => ({ available: false, promises: [], total: 0, version: prev.version + 1, loaded: true }));
      });
    return () => { cancelled = true; };
  }, [base, request, reloads]);
  const reload = useCallback(() => setReloads((n) => n + 1), []);
  return { ...state, reload };
}

// The Waves blog search (GATE_REPORT_BLOG_POST): offered while the server
// answers available for this visit (its own service line is pest). A failed
// read is no section.
export function useBlogPostOffer({ base, request }) {
  const [state, setState] = useState({ available: false, posts: [] });
  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => request(`${base}/blog-posts`))
      .then((data) => {
        if (cancelled) return;
        const available = data?.available === true;
        setState({ available, posts: available && Array.isArray(data?.posts) ? data.posts : [] });
      })
      .catch(() => { if (!cancelled) setState({ available: false, posts: [] }); });
    return () => { cancelled = true; };
  }, [base, request]);
  const search = useCallback((query) => request(`${base}/blog-posts?q=${encodeURIComponent(query)}`), [base, request]);
  const lookup = useCallback((id) => request(`${base}/blog-posts?id=${encodeURIComponent(id)}`), [base, request]);
  return { available: state.available, posts: state.posts, search, lookup };
}

function BlogPostOption({ post, pressed = false, locked, onPick }) {
  return (
    <Button type="button" variant="secondary" className="tech-visit-action tech-visit-tip" aria-pressed={pressed} disabled={locked} onClick={onPick}>
      <span>
        {post.title}
        <span className="tech-visit-tip-copy">{blogPostPath(post.url)}</span>
      </span>
    </Button>
  );
}

// One Waves blog post for the customer, searched the way Quick Links searches
// links. It goes at the bottom of their report as "From the Waves blog".
// Optional; the server checks the pick is still live when the visit completes.
// `quiet` (the lawn sheet): no "Search the Waves blog" label and no "Pick 1
// (optional)" hint; the box keeps its name as an aria-label and the section keeps
// the hint as its aria-description.
export function BlogPostSection({ search, value, locked, onChange, quiet = false, pairedFromTip = false }) {
  // The search's coverage and "Suggest a post" belong to the office form only
  // (owner 2026-10-03: the tech screen is going away and new work goes to the
  // admin UI), so this sheet keeps the plain list it had.
  const { query, setQuery, results, status } = useBlogPostSearch(search);
  return (
    <section className="tech-visit-choice-section" aria-label="Blog post" {...(quiet ? { 'aria-description': 'Pick 1 (optional)' } : {})}>
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Blog post</h3>
        {(!quiet || value) && <span className="tech-visit-muted">{value ? (pairedFromTip ? 'Paired from tip' : '1 picked') : 'Pick 1 (optional)'}</span>}
      </div>
      {value ? (
        <>
          <div className="tech-visit-tip-list">
            <BlogPostOption post={value} pressed locked={locked} onPick={() => onChange(null)} />
          </div>
          <div className="tech-visit-tile-grid">
            <Chip disabled={locked} label="Remove" onClick={() => onChange(null)} />
          </div>
        </>
      ) : (
        <>
          {quiet ? (
            <div className="ui-field tech-visit-field relative">
              <WavesFace className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 opacity-60" />
              <Input className="tech-visit-control !pl-10 !pr-10" type="search" aria-label="Search the Waves blog" value={query} disabled={locked} onChange={(e) => setQuery(e.target.value)} />
            </div>
          ) : (
            <Field label="Search the Waves blog" className="tech-visit-field">
              <Input className="tech-visit-control !pr-10" type="search" value={query} disabled={locked} onChange={(e) => setQuery(e.target.value)} />
            </Field>
          )}
          <div className="tech-visit-tip-list">
            {results.map((post) => <BlogPostOption key={post.id} post={post} locked={locked} onPick={() => onChange(post)} />)}
            {status === 'searching' && <p className="tech-visit-muted">Searching…</p>}
            {status === 'failed' && <p className="tech-visit-muted">The blog search didn’t answer. Try again.</p>}
            {status === 'done' && !results.length && <p className="tech-visit-muted">No live posts match.</p>}
          </div>
        </>
      )}
    </section>
  );
}

export function PromisesSection({ promises, total, marks, locked, onChange }) {
  // Each mark keeps the wording version it was made against (PromiseCheck).
  const setMark = (promise, mark) => onChange(toggledMarks(marks, promise, mark));
  return (
    <section className="tech-visit-choice-section" aria-label="Promises we made">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Promises we made</h3>
        <span className="tech-visit-muted">{promiseCountLabel(promises.length, total)}</span>
      </div>
      {promises.map((promise) => {
        const entry = currentMark(marks, promise);
        return (
          <div key={promise.id} className="tech-visit-promise">
            <p className="tech-visit-promise-text">{promise.description}</p>
            <p className="tech-visit-muted">{promiseSourceLabel(promise)}</p>
            <div className="tech-visit-tile-grid tech-visit-tile-grid--3" role="group" aria-label={`Mark: ${promise.description}`}>
              {PROMISE_MARKS.map((option) => (
                <Chip
                  key={option.value}
                  disabled={locked}
                  label={option.label}
                  pressed={entry?.mark === option.value}
                  onClick={() => setMark(promise, option.value)}
                />
              ))}
            </div>
            {entry?.mark === 'partly' && (
              <Field label="What’s still left?" className="tech-visit-field">
                <Input
                  className="tech-visit-control"
                  value={entry.stillLeft || ''}
                  maxLength={STILL_LEFT_MAX}
                  disabled={locked}
                  onChange={(e) => onChange({ ...marks, [promise.id]: { ...entry, stillLeft: e.target.value } })}
                />
              </Field>
            )}
          </div>
        );
      })}
      <p className="tech-visit-muted">Promises left unmarked stay open and stay out of the report.</p>
    </section>
  );
}

// The visit's saved spray trace (GET /tech/services/:id/treatment-zone),
// read once and replaced by what the tracer saves. `enabled` is false while
// the treatment-zone map is off, and the trace step is then left out.
// The visit's saved trace. A read that failed is not "no trace": failed holds
// the send (a saved perimeter would still show on the customer's report)
// until reload reads it again.
export function useVisitTrace({ serviceId, request }) {
  const [state, setState] = useState({ loaded: false, failed: false, enabled: false, zone: null, reusableOutline: null });
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setState((prev) => ({ ...prev, loaded: false, failed: false }));
    request(`/tech/services/${serviceId}/treatment-zone`)
      .then((data) => {
        if (!cancelled) setState({ loaded: true, failed: false, enabled: data?.enabled === true, zone: data?.treatmentZone || null, reusableOutline: data?.reusableOutline || null });
      })
      .catch(() => { if (!cancelled) setState({ loaded: true, failed: true, enabled: false, zone: null, reusableOutline: null }); });
    return () => { cancelled = true; };
  }, [request, serviceId, reads]);
  const saved = useCallback((zone) => setState((prev) => ({ ...prev, zone: zone || prev.zone, reusableOutline: null })), []);
  const reload = useCallback(() => setReads((n) => n + 1), []);
  return { ...state, saved, reload };
}

// The traced perimeter's length, when the saved trace is a perimeter (with
// or without "Interior spray too", which keeps the perimeter's length): that
// length is the perimeter spray's linear feet on the record. A lawn or yard
// outline, or a trace with no length, is no perimeter.
const PERIMETER_CAPTURES = new Set(['perimeter', 'interior']);
export function perimeterFeetOf(zone) {
  if (!zone) return null;
  if (!PERIMETER_CAPTURES.has(zone.capture_mode ?? zone.captureMode ?? 'perimeter')) return null;
  const feet = Math.round(Number(zone.linear_ft ?? zone.linearFt));
  return Number.isFinite(feet) && feet > 0 ? feet : null;
}

// `optional` (the visit step, owner 2026-10-22): says "Optional" until a trace is saved; a trace never holds the send.
// `tracer`: the inline tracer, open under the button. `busy` (a report being written): the button waits, so the
// tracer never opens just before the sheet moves to the report step. No trace offered: nothing renders, except an
// open tracer, which stays mounted in the same place when the offer goes (a product changed while tracing), so its
// points and a save in flight stay and its Done or × still closes it.
export function TraceSection({ trace, locked, busy = false, onTrace, optional = false, tracer = null, outlineReuse }) {
  const standaloneReuse = !trace ? outlineReuse?.reusableOutline : null;
  if (!trace && !tracer && !standaloneReuse) return null;
  return (
    <section className="tech-visit-choice-section">
      {trace && <TraceOffer trace={trace} locked={locked || busy} onTrace={onTrace} optional={optional} outlineReuse={outlineReuse} />}
      {standaloneReuse && (
        <OptionalOutlineReuseBanner
          reusableOutline={standaloneReuse}
          outlineReuse={outlineReuse}
          disabled={locked || busy}
          onEdit={onTrace}
        />
      )}
      {tracer}
    </section>
  );
}

function TraceOffer({ trace, locked, onTrace, optional, outlineReuse }) {
  const feet = perimeterFeetOf(trace.zone);
  return (
    <>
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Trace where we sprayed</h3>
        {trace.zone
          ? <span className="tech-visit-muted">{feet ? `Perimeter traced · ${feet} ft` : 'Traced'}</span>
          : optional && <span className="tech-visit-muted">Optional</span>}
      </div>
      <OptionalOutlineReuseBanner
        reusableOutline={!trace.zone ? trace.reusableOutline : null}
        outlineReuse={outlineReuse}
        disabled={locked}
        onEdit={onTrace}
      />
      <p className="tech-visit-muted">Drag along where you sprayed on the satellite photo of the home. The line shows on the customer’s report.</p>
      <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" disabled={locked} onClick={onTrace}>
        {trace.zone ? 'Retrace' : 'Trace'}
      </Button>
    </>
  );
}

// The report's titled parts, as the server's parser reads them: each title
// on its own line or inline before its text ("WHAT WE FOUND: …"). Text
// before the first title, or a report with no titles, is one untitled part.
const REPORT_TITLES = [
  ['WHAT WE FOUND', 'What we found'],
  ['WHAT WE DID AND WHY', 'What we did and why'],
  ['WHAT WE DID', 'What we did'],
  ['WHAT TO EXPECT', 'What to expect'],
  ["WHAT'S NEXT", 'What’s next'],
];
// Titles are capitals, alone on their line or before a colon, so a sentence
// that opens "What we found…" stays text.
const TITLE_RE = new RegExp(`^(${REPORT_TITLES.map(([title]) => title.replace("'", "['’]")).join('|')})\\s*(?::\\s*(.*))?$`);

export function reportParts(text) {
  const parts = [];
  let current = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = TITLE_RE.exec(line);
    if (match) {
      const key = match[1].toUpperCase().replace('’', "'");
      current = { title: REPORT_TITLES.find(([title]) => title === key)[1], lines: match[2]?.trim() ? [match[2].trim()] : [] };
      parts.push(current);
      continue;
    }
    if (!current) {
      current = { title: null, lines: [] };
      parts.push(current);
    }
    current.lines.push(line);
  }
  return parts.map((part) => ({ title: part.title, text: part.lines.join(' ') }));
}

// What went into the report, shown while it is written.
export function WritingView({ sources }) {
  return (
    <div className="tech-visit-card" role="status" aria-live="polite">
      <p className="tech-visit-section-title">Writing the report…</p>
      <p className="tech-visit-muted">Writing from</p>
      <ul className="tech-report-sources">
        {sources.map((source) => <li key={source}>{source}</li>)}
      </ul>
    </div>
  );
}

function withLine(photoCount, traced) {
  const photos = photoCount ? `your ${photoCount} photo${photoCount === 1 ? '' : 's'}` : '';
  const items = [photos, traced ? 'the trace' : ''].filter(Boolean);
  return items.length ? `With ${items.join(' and ')}.` : '';
}

// Lane voice fill (GATE_LANE_VOICE_FILL, Fast Complete step 2): a specialty
// visit's own record, its places and one value per finding group, as the note
// filled it and the tech confirmed it. A read fills only what is still empty
// and nobody picked; Change is the tech's own pick and the words it came from
// no longer show beside it. The report and the completion are written from
// this record.
export const EMPTY_LANE_RECORD = Object.freeze({ areas: [], values: {}, actions: [], heard: { areas: {}, values: {}, actions: {} }, picked: [] });
const LANE_TITLES = {
  bed_bug_treatment: 'Bed bug',
  fire_ant: 'Fire ant',
  tick_control: 'Tick',
  bee_wasp_removal: 'Bee & wasp',
  mud_dauber_removal: 'Mud dauber',
  mosquito: 'Mosquito',
  mosquito_misting_service: 'Misting system',
  mosquito_misting_install: 'Misting install',
  dethatching: 'Dethatching',
  plugging: 'Plugging',
  top_dressing: 'Top dressing',
  lawn_soil_test: 'Soil test',
  area_addon_bed_pre_emergent: 'Bed pre-emergent',
  area_addon_fire_ant_yard: 'Fire ant yard',
  area_addon_hardscape_weed: 'Hard-surface weed',
  area_addon_lawn_insect_preventive: 'Lawn insect preventive',
  area_addon_lawn_insect_spot: 'Lawn insect spot',
  area_addon_web_sweep: 'Web sweep',
};

// The work the sheet offers: never the inspection-only or deferred choices,
// which end the visit another way and stay on the full form.
const workActions = (preset) => preset.protocols.filter((action) => action.exclusive !== true);

// What the record's work still needs before Complete ('' when nothing).
export function laneWorkHold(preset, record, productCount) {
  if (!record.actions.length && !productCount) return 'Pick the work you did (Change beside Work done), or add the product you applied.';
  const applied = !productCount && workActions(preset).find((action) => action.treatmentApplied && record.actions.includes(action.label));
  if (applied) return `Add the product you applied for “${applied.label}”.`;
  const findings = Object.values(record.values);
  return specialtyFindingActionConflict(preset, findings, record.actions)
    || (specialtyCompletedWorkWithoutAction(preset, findings, record.actions) ? 'Pick the work you did: tap Change beside Work done.' : '');
}


// A list on the record (the places, the work done) after a read: what the
// lane offers of what was heard, only while nothing is on it and nobody picked.
function heardList(record, key, entries, entryKey, offered) {
  if (record[key].length || record.picked.includes(key)) return [record[key], record.heard[key]];
  const kept = entries.filter((entry) => offered.includes(entry[entryKey]));
  return [kept.map((entry) => entry[entryKey]), Object.fromEntries(kept.map((entry) => [entry[entryKey], entry.quote]))];
}

// The record after a read (the lane reader's answer): the places and the work while none
// are set or picked, and a group's value when the group is empty, nobody
// picked it, and the value sits with what is chosen by the tap's own rule (a
// value that would drop a chosen one stays unpicked).
export function mergeLaneRecord(record, facts, preset) {
  if (facts?.status !== 'read' || !preset) return record;
  const picked = new Set(record.picked);
  const [areas, heardAreas] = heardList(record, 'areas', facts.areas, 'area', preset.areas);
  const [actions, heardActions] = heardList(record, 'actions', facts.actions || [], 'action', workActions(preset).map((action) => action.label));
  const values = { ...record.values };
  const heardValues = { ...record.heard.values };
  for (const finding of facts.findings) {
    const group = preset.findingGroups.find((item) => (
      item.key === finding.group && item.options.some((option) => option.value === finding.value)
    ));
    if (!group || values[group.key] || picked.has(group.key)) continue;
    const chosen = Object.values(values);
    if (chosen.every((value) => reconcileDependentFindingSelections(preset, chosen, group, finding.value).includes(value))) {
      values[group.key] = finding.value;
      heardValues[group.key] = { value: finding.value, quote: finding.quote };
    }
  }
  return { ...record, areas, actions, values, heard: { areas: heardAreas, actions: heardActions, values: heardValues } };
}

// The tech's own pick: a place toggled, or a group's value set (or cleared,
// ''), the tap's rule dropping a value it excludes.
// The tech's own pick drops the words a fill stood on: a toggled place's,
// the edited group's, and those of a value the pick reconciled away, so
// picking the filled value again shows no quote as if the note had just said
// it (Codex P2 r3 on #5632, the typed record's rule).
export function changeLaneRecord(record, key, value, preset) {
  const picked = [...new Set([...record.picked, key])];
  if (key === 'areas' || key === 'actions') {
    const list = record[key].includes(value) ? record[key].filter((item) => item !== value) : [...record[key], value];
    const heardList = Object.fromEntries(Object.entries(record.heard[key]).filter(([item]) => item !== value));
    return { ...record, [key]: list, picked, heard: { ...record.heard, [key]: heardList } };
  }
  const group = preset.findingGroups.find((item) => item.key === key);
  const kept = reconcileDependentFindingSelections(preset, Object.values(record.values), group, value);
  const values = Object.fromEntries(preset.findingGroups
    .map((item) => [item.key, item.options.find((option) => kept.includes(option.value))?.value || ''])
    .filter(([, chosen]) => chosen));
  const heardValues = Object.fromEntries(Object.entries(record.heard.values)
    .filter(([groupKey, entry]) => groupKey !== key && values[groupKey] === entry.value));
  return { ...record, values, picked, heard: { ...record.heard, values: heardValues } };
}

// "<Lane> record heard from you": each field with what was heard and a
// Change; a group the note left unclear asks to be picked.
export function LaneRecordCard({ lane, preset, record, unclear = [], readFailed = false, locked, onChange }) {
  const [open, setOpen] = useState(null);
  const titleId = useId();
  const listRow = (key, label, options) => ({
    key, label, options, multi: true, value: record[key].join(' · '),
    quotes: [...new Set(record[key].map((item) => record.heard[key][item]).filter(Boolean))],
  });
  const rows = [
    listRow('areas', 'Where', preset.areas),
    listRow('actions', 'Work done', workActions(preset).map((action) => action.label)),
    ...preset.findingGroups.map((group) => {
      const heard = record.heard.values[group.key];
      return {
        key: group.key,
        label: group.label,
        value: record.values[group.key] || '',
        quotes: heard && heard.value === record.values[group.key] ? [heard.quote] : [],
        options: group.options.map((option) => option.value),
      };
    }),
  ];
  return (
    <section className="tech-visit-card tech-lane-record" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">{`${LANE_TITLES[lane] || 'Visit'} details`}</h3>
      {readFailed && <p className="tech-visit-muted tech-visit-status--warn" role="status">Couldn’t read your note for this just now. Pick each one, or write the report again.</p>}
      {rows.map((row) => (
        <div key={row.key} className="tech-lane-row">
          <div className="tech-visit-section-head">
            <span className="tech-lane-label">{row.label}</span>
            <Button
              type="button"
              variant="ghost"
              className="tech-visit-action"
              aria-expanded={open === row.key}
              aria-label={`Change ${row.label}`}
              disabled={locked}
              onClick={() => setOpen(open === row.key ? null : row.key)}
            >
              Change
            </Button>
          </div>
          {row.value ? <p className="tech-lane-value">{row.value}</p> : (
            <p className={cn('tech-lane-value tech-lane-value--empty', unclear.includes(row.key) && 'tech-visit-status--warn')}>
              {unclear.includes(row.key) ? 'Not clear from your note. Pick one.' : (readFailed ? 'Not picked' : 'Not said')}
            </p>
          )}
          {row.quotes.length > 0 && <p className="tech-visit-muted">{row.quotes.map((quote) => `“${quote}”`).join(' · ')}</p>}
          {open === row.key && (
            <div className="tech-visit-tile-grid" role="group" aria-label={row.label}>
              {row.options.map((option) => (
                <Chip
                  key={option}
                  label={option}
                  disabled={locked}
                  pressed={row.multi ? record[row.key].includes(option) : row.value === option}
                  onClick={() => {
                    onChange(row.key, row.multi || row.value !== option ? option : '');
                    // One value per finding: the pick is the answer. Places
                    // take several, so their list stays open.
                    if (!row.multi) setOpen(null);
                  }}
                />
              ))}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

// Typed voice fill (GATE_TYPED_VOICE_FILL, Fast Complete step 3): a typed
// visit's own record, its typed form's values as the note filled them and
// the tech confirmed them, with the activity score for a form whose score
// the tech sets. A read fills only a field still empty that nobody picked
// (the server judged each fill beside the record's values); Change is the
// tech's own pick and the words it came from no longer show beside it.
export const EMPTY_TYPED_RECORD = Object.freeze({ values: {}, heard: {}, picked: [], score: null, heardScore: null });

// The fields the card shows, as the office form shows them: never one
// filled from the products (autoFilled) or a companion's. A pesticide
// compliance field (pesticideOnly) is left to the completion, which refuses
// a visit that needs it, as the office form's own note says.
export const typedCardFields = (schema) => (schema?.fields || []).filter((field) => !field.autoFilled && !field.pesticideOnly && !field.companionOnly);

// The form's activity score is the tech's to set (no field derives it).
export const typedScoreIsTechs = (schema) => !!schema?.activity && !schema.activity.deriveField;

export function mergeTypedRecord(record, facts) {
  if (facts?.status !== 'read') return record;
  const picked = new Set(record.picked);
  const values = { ...record.values };
  const heard = { ...record.heard };
  for (const [key, value] of Object.entries(facts.values || {})) {
    if (typeof value !== 'string' || !value || picked.has(key) || String(values[key] ?? '').trim()) continue;
    values[key] = value;
    // One quote per words heard: two values said in the same words show them once.
    heard[key] = { value, quotes: [...new Set((facts.heard?.[key] || []).map((entry) => entry?.quote).filter(Boolean))] };
  }
  // The technician's own rating, heard on a form whose score they set
  // (step 4), fills only while they have set none.
  const heardScore = Number.isInteger(facts.score?.value) && record.score == null && !picked.has('score')
    ? { value: facts.score.value, quote: facts.score.quote }
    : null;
  return { ...record, values, heard, ...(heardScore ? { score: heardScore.value, heardScore } : {}) };
}

// The tech's own rating (or none): the words a heard rating stood on go.
export const scoreTypedRecord = (record, score) => ({ ...record, score, heardScore: null, picked: [...new Set([...record.picked, 'score'])] });

// The tech's own pick: a field set, or cleared (''). The words a fill stood
// on go with it, even when the filled value is picked again (Codex P2 r3 on
// #5632, the office form's same rule).
export function changeTypedRecord(record, key, value) {
  const values = { ...record.values };
  if (value === '' || value == null) delete values[key];
  else values[key] = value;
  const heard = { ...record.heard };
  delete heard[key];
  return { ...record, values, heard, picked: [...new Set([...record.picked, key])] };
}

// A chips field's value is its picked options joined ", " in the form's own
// order, as the full form stores it.
function toggleChip(field, current, option) {
  const chosen = new Set(String(current || '').split(',').map((part) => part.trim()).filter(Boolean));
  if (chosen.has(option)) chosen.delete(option);
  else chosen.add(option);
  return field.options.filter((item) => chosen.has(item)).join(', ');
}

function TypedRecordRow({ schemaType, field, record, unclear, emptyLabel = 'Not said', locked, open, onOpen, onChange }) {
  const value = record.values[field.key] ?? '';
  const required = typedFieldRequiredNow(field, record.values);
  const heard = record.heard[field.key];
  const quotes = heard && heard.value === value ? heard.quotes : [];
  const name = typedFieldLabel(schemaType, field, record.values);
  const label = `${name}${required ? ' (required)' : ''}`;
  const heardLine = quotes.length > 0 && <p className="tech-visit-muted">{quotes.map((quote) => `“${quote}”`).join(' · ')}</p>;
  if (field.type === 'text' || field.type === 'count') {
    return (
      <div className="tech-lane-row">
        <Field label={label} className="tech-visit-field">
          <Input
            className="tech-visit-control"
            value={value}
            disabled={locked}
            {...(field.type === 'count' ? { inputMode: 'numeric', pattern: '[0-9]*', maxLength: 4 } : {})}
            onChange={(event) => onChange(field.key, field.type === 'count' ? event.target.value.replace(/\D/g, '').slice(0, 4) : event.target.value)}
          />
        </Field>
        {!value && unclear.includes(field.key) && <p className="tech-visit-muted tech-visit-status--warn">Not clear from your note. Enter the number.</p>}
        {heardLine}
      </div>
    );
  }
  const ask = field.type === 'chips' ? 'Not clear from your note. Pick what applies.' : 'Not clear from your note. Pick one.';
  let shown = <p className="tech-lane-value tech-lane-value--empty">{emptyLabel}</p>;
  if (value) shown = <p className="tech-lane-value">{value}</p>;
  else if (unclear.includes(field.key)) shown = <p className="tech-lane-value tech-lane-value--empty tech-visit-status--warn">{ask}</p>;
  return (
    <div className="tech-lane-row">
      <div className="tech-visit-section-head">
        <span className="tech-lane-label">{label}</span>
        <Button type="button" variant="ghost" className="tech-visit-action" aria-expanded={open} aria-label={`Change ${field.label}`} disabled={locked} onClick={onOpen}>
          Change
        </Button>
      </div>
      {shown}
      {heardLine}
      {open && (
        <div className="tech-visit-tile-grid" role="group" aria-label={field.label}>
          {field.options.map((option) => {
            const pressed = field.type === 'chips'
              ? String(value).split(',').map((part) => part.trim()).includes(option)
              : value === option;
            return (
              <Chip
                key={option}
                label={option}
                disabled={locked}
                pressed={pressed}
                onClick={() => onChange(field.key, field.type === 'chips' ? toggleChip(field, value, option) : (pressed ? '' : option), field.type !== 'chips')}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function TrapCountOutBanner({ schema, record, priorTrapsSet = null }) {
  const warning = rodentTrapCountOutWarning(schema?.type, record?.values, { priorTrapsSet });
  if (!warning) return null;
  return <p className="tech-visit-muted tech-visit-status--warn" role="status">{warning}</p>;
}

const typedEmptyLabel = (readFailed, preDraft) => (readFailed || preDraft ? 'Not picked' : 'Not said');

// "<Form> record heard from you": the typed form's fields with what was
// heard, a Change (or a box for a count or free text), the optional ones
// behind "More detail" unless they hold a value, are required now or the
// note left them unclear, and the activity score when it is the tech's.
export function TypedRecordCard({ schema, record, unclear = [], scoreUnclear = false, readFailed = false, preDraft, locked, onChange, onScore, priorTrapsSet = null }) {
  const [open, setOpen] = useState(null);
  const [showDetail, setShowDetail] = useState(false);
  const titleId = useId();
  const fields = typedCardFields(schema);
  const primary = (field) => !field.detail || typedFieldRequiredNow(field, record.values)
    || String(record.values[field.key] ?? '').trim() !== '' || unclear.includes(field.key);
  const hidden = fields.filter((field) => !primary(field)).length;
  const scoreLabels = schema?.activity?.techScoreLabels || {};
  const emptyLabel = typedEmptyLabel(readFailed, preDraft);
  return (
    <section className="tech-visit-card tech-lane-record" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">{`${schema?.label || 'Visit'} details`}</h3>
      {readFailed && <p className="tech-visit-muted tech-visit-status--warn" role="status">Couldn’t read your note for this just now. Pick each one, or write the report again.</p>}
      <TrapCountOutBanner schema={schema} record={record} priorTrapsSet={priorTrapsSet} />
      {fields.filter((field) => showDetail || primary(field)).map((field) => (
        <TypedRecordRow
          key={field.key}
          schemaType={schema?.type}
          field={field}
          record={record}
          unclear={unclear}
          emptyLabel={emptyLabel}
          locked={locked}
          open={open === field.key}
          onOpen={() => setOpen(open === field.key ? null : field.key)}
          onChange={(key, value, closes) => {
            onChange(key, value);
            if (closes) setOpen(null);
          }}
        />
      ))}
      {!showDetail && hidden > 0 && (
        <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={() => setShowDetail(true)}>
          {`More (${hidden})`}
        </Button>
      )}
      {typedScoreIsTechs(schema) && (
        <div className="tech-lane-row">
          <span className="tech-lane-label">{`${schema.activity.label || 'Activity'} (required)`}</span>
          <div className="tech-visit-tile-grid" role="group" aria-label={schema.activity.label || 'Activity'}>
            {[0, 1, 2, 3, 4, 5].map((score) => (
              <Chip
                key={score}
                label={scoreLabels[score] ? `${score} ${scoreLabels[score]}` : String(score)}
                disabled={locked}
                pressed={record.score === score}
                onClick={() => onScore(record.score === score ? null : score)}
              />
            ))}
          </div>
          {record.score == null && scoreUnclear && <p className="tech-visit-muted tech-visit-status--warn">Not clear from your note. Pick one.</p>}
          {record.heardScore && record.heardScore.value === record.score && <p className="tech-visit-muted">{`“${record.heardScore.quote}”`}</p>}
        </div>
      )}
    </section>
  );
}

// The sweep chip on the older short form, which has no note read: one tap
// records the sweep. The report flow has none (owner 2026-10-09: the tech
// says it in the note or it is not on the record).
export function SweepChip({ on, locked, onToggle }) {
  return (
    <Chip
      disabled={locked}
      pressed={on === true}
      label={on ? 'Swept eaves and webs ✕' : '+ Swept eaves'}
      onClick={onToggle}
    />
  );
}

export function ReportCard({
  draft, editing, stale, locked, photoCount, traced, blogPost, onEdit, onDoneEditing, onChangeText, onWriteAgain,
}) {
  const textId = useId();
  const extra = withLine(photoCount, traced);
  if (draft.reportNote) {
    return (
      <ReportNoteCard draft={draft} textId={textId} stale={stale} locked={locked} extra={extra} blogPost={blogPost} onWriteAgain={onWriteAgain} />
    );
  }
  const edited = draft.text.trim() !== draft.base.trim();
  const parts = reportParts(draft.text);
  return (
    <section className="tech-visit-card tech-report-card" aria-labelledby={`${textId}-title`}>
      <div className="tech-visit-section-head">
        <h3 id={`${textId}-title`} className="tech-visit-section-title">Report the customer will see</h3>
        <span className="tech-visit-muted">{edited ? 'Edited by you' : 'Written for you'}</span>
      </div>
      {draft.deterministic && (
        <p className="tech-visit-muted">The writer was unavailable, so this is the standard report. Write again to try the writer.</p>
      )}
      {stale && (
        <p className="tech-visit-muted tech-visit-status--warn" role="status">You changed the visit after this report was written. Tap Rewrite so it matches{edited ? "; that replaces your edits" : ""}.</p>
      )}
      {editing ? (
        <Field label="Edit the report" className="tech-visit-field">
          <Textarea id={textId} className="tech-visit-control" rows={12} value={draft.text} disabled={locked} onChange={(e) => onChangeText(e.target.value)} />
        </Field>
      ) : (
        <div className="tech-report-parts">
          {parts.map((part, index) => (
            <div key={`${part.title || 'text'}-${index}`}>
              {part.title && <h4 className="tech-report-part-title">{part.title}</h4>}
              <p className="tech-report-part-text">{part.text}</p>
            </div>
          ))}
        </div>
      )}
      {extra && <p className="tech-visit-muted">{extra}</p>}
      {blogPost && <p className="tech-visit-muted">At the bottom, from the Waves blog: {blogPost.title}</p>}
      <div className="tech-visit-tile-grid">
        <Chip disabled={locked} label={editing ? 'Done editing' : 'Edit'} onClick={editing ? onDoneEditing : onEdit} />
        <Chip disabled={locked} label="Write again" onClick={onWriteAgain} />
      </div>
    </section>
  );
}

// Why the standard sentence stands in: the note step could not run (try again as is), the note held nothing for the
// customer, or the tidied note broke a report rule (change the note).
const NOTE_STEP_DOWN = new Set(['timeout', 'writer_unavailable', 'screen_unavailable']);
export function fixedNoteLine(reason) {
  if (NOTE_STEP_DOWN.has(reason)) return 'Your note could not be read just now, so the report shows the standard sentence. Write again to try once more.';
  if (reason === 'no_note') return 'You left no note, so the report shows the standard sentence. Say what you did on the visit and write again to use your words.';
  if (reason === 'note_too_long') return 'Your note is too long for the report, so the report shows the standard sentence. Shorten the note and write again.';
  if (reason === 'nothing_for_customer') return 'Your note had nothing for the customer, so the report shows the standard sentence.';
  return 'Your note could not go on the report as said, so the report shows the standard sentence. To try again, change the note on the visit and write again.';
}

// The report card on a note visit (GATE_REPORT_OWN_NOTE): the tech's own note as the customer will read it, tidied or
// the standard sentence. It is not edited here: the tech changes the note on the visit and writes again.
function ReportNoteCard({ draft, textId, stale, locked, extra, blogPost, onWriteAgain }) {
  const fixed = draft.reportNote.source === 'fixed';
  return (
    <section className="tech-visit-card tech-report-card" aria-labelledby={`${textId}-title`}>
      <div className="tech-visit-section-head">
        <h3 id={`${textId}-title`} className="tech-visit-section-title">Your note on the customer’s report</h3>
        <span className="tech-visit-muted">{fixed ? 'Standard sentence' : 'From your note'}</span>
      </div>
      {fixed && <p className="tech-visit-muted">{fixedNoteLine(draft.noteReason)}</p>}
      {stale && (
        <p className="tech-visit-muted tech-visit-status--warn" role="status">You changed the visit after this was written. Tap Rewrite so it matches.</p>
      )}
      <p className="tech-report-part-text">{draft.text}</p>
      {extra && <p className="tech-visit-muted">{extra}</p>}
      {blogPost && <p className="tech-visit-muted">At the bottom, from the Waves blog: {blogPost.title}</p>}
      <div className="tech-visit-tile-grid">
        <Chip disabled={locked} label="Write again" onClick={onWriteAgain} />
      </div>
    </section>
  );
}

// A footer for a step that is not the completion itself: the reason it is
// held, then one full-width action (`children` go first, e.g. "Check stock").
export function StepFooter({ reason, error = '', warn, statusStrip, label, onAction, busy, disabled, secondaryAction = null, coverProps, children }) {
  return (
    <footer className={cn('tech-visit-footer tech-visit-footer--stacked', secondaryAction && 'tech-visit-footer--one-tap')} {...coverProps}>
      {error && <ActionFeedback error className="tech-visit-feedback">{error}</ActionFeedback>}
      {reason && <p className={cn('tech-visit-muted', warn && 'tech-visit-status--warn')} role="status">{reason}</p>}
      {statusStrip}
      <div className="tech-visit-actions">
        {children}
        <Button className="tech-visit-action tech-visit-complete tech-visit-wide" onClick={onAction} loading={busy} disabled={disabled || !!reason}>
          {label}
        </Button>
      </div>
      {secondaryAction && (
        <div className="tech-visit-secondary-row">
          <Button
            type="button"
            variant="ghost"
            className="tech-visit-action tech-visit-secondary-link"
            loading={secondaryAction.loading}
            disabled={secondaryAction.disabled}
            onClick={secondaryAction.onAction}
          >
            {secondaryAction.label}
          </Button>
        </div>
      )}
    </footer>
  );
}

// A confirmable completion prompt (the edited-report heads-up, a promise
// that changed after the report was written): the server's own words, then
// send as is or go back. A Go back that could not discard the attempt saved
// on this device keeps the prompt open, so its error shows here, as on the
// recovered-completion view.
export function ConfirmPrompt({ prompt, error, onConfirm, onBack, busy }) {
  return (
    <div className={cn('tech-visit-card', 'tech-report-confirm')} role="alertdialog" aria-label="Before this goes out">
      <p className="tech-visit-section-title">Before this goes out</p>
      {String(prompt.message || '').split('\n').filter(Boolean).map((line) => (
        <p key={line} className="tech-visit-muted">{line}</p>
      ))}
      {error && <ActionFeedback error className="tech-visit-feedback">{error}</ActionFeedback>}
      <div className="tech-visit-tile-grid">
        <Chip label="Go back" disabled={busy} onClick={onBack} />
        <Chip label="Send as is" disabled={busy} onClick={onConfirm} />
      </div>
    </div>
  );
}

const money = (value) => `$${Number(value).toFixed(2)}`;
// What became of the report message, from the completion's own status and
// reason: a held, blocked or failed message says so, never silence.
// The status is the text or app message only: a customer who prefers the app
// gets it there, so a sent message never says "text", and the report email
// goes out on its own, so a message that did not go never says nothing went.
const SMS_RESULT = {
  deferred: () => 'The report is queued and goes out in the customer’s messaging hours.',
  no_phone: () => 'No phone on file, so no text or app message went out. The report is in the customer’s portal.',
  skipped_recap_sms_already_sent: () => 'A message already went to the customer for this visit.',
  suppressed_delivery_mode: () => 'Nothing was sent: this visit’s report is not sent to customers.',
  blocked: (reason) => `No text or app message went out: ${reason || 'the customer’s message settings held it'}.`,
  failed: (reason) => `The text or app message did not go out${reason ? ` (${reason})` : ''}. The office can resend it.`,
};
// Nothing to tell the technician: it went out, or none was asked for.
const SMS_FINE = new Set(['sent', 'sending', 'not_requested']);
function smsLine(result) {
  const status = result?.completionSmsStatus;
  if (!status || SMS_FINE.has(status)) return null;
  const reason = String(result.completionSmsError || '').trim();
  return SMS_RESULT[status]?.(reason) || `No text or app message went to the customer${reason ? `: ${reason}` : ''}.`;
}

// An invoice settled by the annual prepay keeps its total (status
// 'prepaid'), so it is settled, never shown as due or collected.
const SETTLED_BILL = new Set(['paid', 'prepaid', 'processing']);

function billLine(result) {
  if (!result?.invoiceId) return null;
  if (SETTLED_BILL.has(result.invoiceStatus)) return null;
  // invoiceTotal is the amount still due, so a paid bill names no amount.
  const due = Number(result.invoiceTotal);
  if (!(result.invoiceTotal != null && Number.isFinite(due) && due > 0)) return null;
  // A third-party Bill-To invoice is the payer's to pay, never collected from
  // the customer at the door. Who owes it, not whether it went: an AP email
  // can fail and statement payers get it on their statement.
  return result.invoicePayerBilled === true ? `Bill: ${money(due)}, billed to the payer on file.` : `Bill: ${money(due)} due.`;
}

// Which promises marked Done the completion closed: marks are applied before
// /complete answers, and a reworded or failed one stays open (the office is
// told). Read back from the open list, never assumed from the taps.
function usePromisesStillOpen({ base, request, ids }) {
  const [open, setOpen] = useState(null);
  const key = ids.join(',');
  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    request(`${base}/promises?include=${encodeURIComponent(key)}`)
      .then((data) => {
        if (!cancelled && data?.available === true) setOpen(new Set((data.promises || []).map((promise) => String(promise.id))));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [base, request, key]);
  return open;
}

// After Send and finish: a report that did not go out, a bill still due, and
// which promises are off the customer's open list. Off the list is not proof
// the completion closed one (the office may have moved it to another
// customer), so it never says "closed".
export function SentSummary({ result, doneMarks = [], base, request, followupBooking = false }) {
  const open = usePromisesStillOpen({ base, request, ids: doneMarks.map((mark) => String(mark.id)) });
  if (!result) return null;
  const lines = [smsLine(result), billLine(result)].filter(Boolean);
  const booking = followupBooking && result.followupSuggestion?.required && result.followupSuggestion.suggestedDate;
  if (!lines.length && !booking && !(open && doneMarks.length)) return null;
  return (
    <div>
      {lines.map((line) => <p key={line} className="tech-visit-muted">{line}</p>)}
      {open && doneMarks.map((mark) => (
        <p key={mark.id} className="tech-visit-muted">
          {open.has(String(mark.id)) ? `Still open: ${mark.description}. The office will settle it.` : `Off the customer’s open list: ${mark.description}`}
        </p>
      ))}
      {booking && <FollowupBooking suggestion={result.followupSuggestion} base={base} request={request} />}
    </div>
  );
}

// "Thursday, October 15", a follow-up's ET calendar day.
const followupDay = (date) => formatETDateOnly(date, { weekday: 'long', month: 'long', day: 'numeric' });

// The follow-up a completion suggests (GATE_TYPED_VOICE_FILL, step 3 "after
// sending": bed bug, flea, cockroach and the knockdowns), booked in one tap
// on its suggested day as a pending visit, the office's Schedule follow-up
// (POST /admin/dispatch/:id/schedule-followup; the server re-derives the
// suggestion and books it once per visit). No suggestion, nothing shown.
export function FollowupBooking({ suggestion, base, request }) {
  const [state, setState] = useState({ status: 'idle', message: '' });
  if (!suggestion?.required || !suggestion.suggestedDate) return null;
  const days = Number.isFinite(Number(suggestion.days)) && Number(suggestion.days) > 0 ? ` (${Number(suggestion.days)} days)` : '';
  const book = async () => {
    setState({ status: 'booking', message: '' });
    try {
      const answer = await request(`${base}/schedule-followup`, { method: 'POST', body: JSON.stringify({ date: suggestion.suggestedDate }) });
      const day = followupDay(answer?.appointment?.scheduledDate || suggestion.suggestedDate);
      setState({
        status: 'booked',
        message: answer?.alreadyScheduled
          ? `A follow-up is already on the books for ${day}.`
          : `Follow-up booked for ${day}. It stays pending until the office confirms it.`,
      });
    } catch (err) {
      setState({ status: 'failed', message: `${err?.message || 'The follow-up could not be booked.'} Try again.` });
    }
  };
  return (
    <div data-testid="fast-complete-followup">
      <p className="tech-visit-muted">{`Follow-up suggested: ${followupDay(suggestion.suggestedDate)}${days}`}</p>
      {state.status === 'booked'
        ? <p className="tech-visit-muted" role="status">{state.message}</p>
        : (
          <>
            {state.status === 'failed' && <p className="tech-visit-muted tech-visit-status--warn" role="status">{state.message}</p>}
            <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" loading={state.status === 'booking'} onClick={book}>
              Book the follow-up
            </Button>
          </>
        )}
    </div>
  );
}

// The inspection credit a typed inspection offers (the office form's
// "Credit this inspection toward booked service"), on unless the tech turns
// it off. The window is the service's own, so no number is named here.
export function InspectionCreditToggle({ checked, locked, onChange }) {
  return (
    <section className="tech-visit-card" aria-label="Inspection credit">
      <Button type="button" variant="secondary" className="tech-visit-action tech-visit-tip" aria-pressed={checked} disabled={locked} onClick={() => onChange(!checked)}>
        Credit this inspection toward booked service
      </Button>
      <p className="tech-visit-muted">Applies as account credit only if they book. Nothing is credited now.</p>
    </section>
  );
}

// A bill the completion says still needs collecting on the spot: an unpaid
// invoice whose pay link did not go out with the report (a blocked text, no
// phone). Requires invoiceId (never invoiceToken — technicians do not receive
// public bearer pay tokens, and MobilePaymentSheet collects cards via Tap to
// Pay / Card on File using invoiceId alone).
const INVOICE_TEXT_TYPES = new Set(['service_complete_with_invoice', 'service_report_v1_with_invoice']);
export function collectibleBill(result) {
  const amount = Number(result?.invoiceTotal || 0);
  const linkWent = INVOICE_TEXT_TYPES.has(result?.completionSmsType) && result?.completionSmsStatus === 'sent';
  const owed = result?.invoiceId && amount > 0
    && result?.invoicePaymentActionRequired !== false && !SETTLED_BILL.has(result?.invoiceStatus);
  return owed && !linkWent ? { invoiceId: result.invoiceId, invoiceToken: result.invoiceToken || null, amount } : null;
}

// An accepted tender can still be pending. Some card flows return only an
// intent ID, which does not tell us whether the invoice has settled.
function paymentSummary(receipt) {
  if (receipt?.status === 'processing') return 'Payment processing.';
  if (receipt?.covered_by_credit) return 'Covered by account credit.';
  if (receipt?.status === 'paid') return 'Payment collected.';
  if (receipt?.method === 'cash' || receipt?.method === 'check') return 'Payment recorded.';
  return 'Payment submitted. Check the invoice for status.';
}

// Collect it on the spot via the role-scoped MobilePaymentSheet (owner ruling
// 2026-11-04: technicians take cards only — Tap to Pay / Card on File — never
// the public /pay/:token page which offers bank ACH transfer).
export function CollectPayment({ result, service = null, onCollected = null, onPaymentOpen = null }) {
  const bill = useMemo(() => collectibleBill(result), [result]);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [paymentMessage, setPaymentMessage] = useState('');
  useEffect(() => {
    onPaymentOpen?.(sheetOpen);
    return () => { onPaymentOpen?.(false); };
  }, [sheetOpen, onPaymentOpen]);
  if (!bill) return null;
  if (paymentMessage) {
    return (
      <div data-testid="fast-complete-collect">
        <p className="tech-visit-muted" role="status">{paymentMessage}</p>
      </div>
    );
  }
  const paymentService = service || { id: result?.serviceId || 'visit' };
  const handlePaid = (receipt) => {
    setPaymentMessage(paymentSummary(receipt));
    setSheetOpen(false);
    onCollected?.();
  };
  return (
    <div data-testid="fast-complete-collect">
      <p className="tech-visit-muted">The pay link did not reach the customer. They can pay by card now, or the office follows up.</p>
      <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" onClick={() => setSheetOpen(true)}>
        Take payment now ({money(bill.amount)})
      </Button>
      {sheetOpen && (
        <MobilePaymentSheet
          desktopVisible
          hideInvoiceTender
          stackedOverSheet
          service={paymentService}
          invoiceId={bill.invoiceId}
          invoiceToken={bill.invoiceToken || undefined}
          amount={bill.amount}
          onClose={() => setSheetOpen(false)}
          onChargeSuccess={handlePaid}
          onPrepaidRecorded={handlePaid}
        />
      )}
    </div>
  );
}
