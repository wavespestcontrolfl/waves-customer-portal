// client/src/components/tech/FastCompleteParts.jsx
//
// The pieces every Fast Complete sheet shares, whatever the service line:
// the dialog frame and header, the saved view, the visit note with its mic,
// the one-tip picker, and the choice tiles. Each sheet keeps what is its
// own line's (products, photos, findings) and its completion body. The
// /complete submit lives in hooks/useFastCompleteSubmit.js. The amount entry,
// "+ Other product" picker wiring, stale-visit check and footer are shared
// by every sheet that takes products.
import React, { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAdminPortalShellClass, useTechSurfacePortal } from './fieldPortal';
import { ProductWarning } from '../ProductWarnings';
import { createPortal } from 'react-dom';
import { rankTechTips, techTipSubtext, techTipSentLabel } from '../../lib/tech-tips';
import { UNIT_CHOICES } from '../../lib/fast-complete-products';
import { timeOnSiteText } from '../../lib/on-site-time';
import { isMlUnit } from '../../lib/measure-units';
import { blockText } from '../../lib/bait-blocks';
import { methodsForProduct, normalizeApplicationMethod } from '@application-method';
import { accessLinesOf } from '../../lib/schedule-access';
import { getAdminUser } from '../../lib/adminAuth';
import { onStopPhotosChanged } from '../../lib/glasses-stop-photos';
import RATE_UNITS from '../../../../shared/rate-units.json';
import DictationButton from './DictationButton';
import SlideRow from './SlideRow';
import { WavesFace } from '../WavesIcons';
import { ProductPhotoById } from '../ProductPhoto';
import NoteDictationAssist from './NoteDictationAssist';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import TapBar, { TapTools } from './TapBar';
import FastCompleteProductPicker from './FastCompleteProductPicker';
import { Plus } from 'lucide-react';
import { UiSurface, ActionFeedback, Button, CloseButton, Field, Input, Select, Textarea, cn } from '../ui';
import { CaptureReadingContext, HeaderMetaLines, NOT_READING, SheetEditedContext, VisitDetailsContext, resolveHeaderContact } from './FastCompleteHeaderParts';
import CompleteServiceContactBlock from './CompleteServiceContactBlock';
import { keepsClassicCompleteSheet } from '../../lib/classic-complete-sheet';
import '../../styles/tech-workflow.css';
import VisitReviewCode from './VisitReviewCode';
import { usePaidByTap } from '../../lib/tap-paid-visits';
import { finishedVisitNeeds } from '../../lib/finished-visit-needs';
import { SheetDraftContext, useSheetDraft, useSheetDraftStatus } from '../../hooks/useSheetDraft';

// Tips shown before the tech searches or opens the whole list.
// Mirrors MAX_CUSTOM_TIP_CHARS (server tip-library.js): the server rejects a
// longer line, never trims it.
const CUSTOM_TIP_MAX_CHARS = 240;
// The mic on the light sheet: ink outline at rest, filled ink while it listens
// (`red` is DictationButton's listening colour; the admin look keeps red for errors).

export const unitLabel = (unit) => String(unit || '').replace(/_/g, ' ');
export const methodLabel = (value) => {
  const text = String(value || '').replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

// A rate goes on the record only in a unit /complete accepts: the server's
// own list (shared/rate-units.json, read by inventory-units.js), matched
// trimmed and case-blind as it matches them, less its mL units, which this
// sheet never shows (owner ruling 2026-09-27) — a rate the tech can't see
// is not one they confirmed. Any other unit (a catalog oddity such as
// "percent_solution") leaves the row without a rate rather than have the
// server refuse the whole visit.
const SENDABLE_RATE_UNITS = new Set(RATE_UNITS.filter((unit) => !isMlUnit(unit)));
export const isSendableRateUnit = (unit) => SENDABLE_RATE_UNITS.has(String(unit || '').trim().toLowerCase());
/**
 * A rate unit as the record spells it, or null when /complete would refuse
 * it: the catalog and the plan engine spell a unit with spaces ("fl oz",
 * "Fl Oz") where shared/rate-units.json spells it fl_oz, and the server's own
 * normalizer reads both as one unit; a rate sent in the record's spelling is
 * the same rate, in a form the limit checks can sum.
 */
export const rateUnitForRecord = (unit) => {
  const spelled = String(unit || '').trim().toLowerCase().replace(/\s+/g, '_');
  return SENDABLE_RATE_UNITS.has(spelled) ? spelled : null;
};

// A catalog row with the stock on hand a fresh read has for it.
export function withFreshStock(product, fresh) {
  const row = fresh.get(String(product.id));
  return row ? { ...product, inventory_on_hand: row.inventory_on_hand, inventory_unit: row.inventory_unit } : product;
}

// The photo manager opens over the sheet. While it is up the sheet is inert
// and hidden from assistive tech, the way the photo manager treats its own
// marks dialog; `version` moves on each close so the count is read again.
export function usePhotoManager(service) {
  const serviceId = service?.id;
  const [state, setState] = useState({ isOpen: false, version: 0 });
  const open = useCallback(() => setState((prev) => ({ ...prev, isOpen: true })), []);
  const close = useCallback(() => setState((prev) => ({ isOpen: false, version: prev.version + 1 })), []);
  // A glasses photo that joins the visit while the sheet is open is read again too.
  useEffect(() => onStopPhotosChanged(serviceId, () => setState((prev) => ({ ...prev, version: prev.version + 1 }))), [serviceId]);
  return { ...state, open, close, hiddenProps: state.isOpen ? { 'aria-hidden': true, inert: '' } : {} };
}

export function toggleInSet(set, value) {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

export const CLOSED_VISIT_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show']);
const dayOf = (value) => String(value || '').slice(0, 10);
// Letters and digits only: the row's address is built in SQL and the live
// one from fields, so spacing and punctuation may differ, but a different
// unit never matches ("apt 4" vs "apt 5").
const addressKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Whether the tapped row's property is no longer the live visit's. The row's
// property id decides: a move to another unit at the same street is another
// property. A visit never stamped with one (null on both sides) falls back to
// the whole address, unit included. A row without the fields (an older
// payload) gives no verdict.
function propertyMoved(service, visit) {
  const routedId = service?.routedPropertyId;
  if (routedId !== undefined) {
    if (String(routedId ?? '') !== String(visit?.propertyId ?? '')) return true;
    if (routedId != null) return false;
  }
  const live = visit?.address;
  if (!service?.routedAddress || !live?.line1) return false;
  return addressKey(service.routedAddress) !== addressKey([live.line1, live.line2, live.city, live.state, live.zip].join(' '));
}

// The schedule row the tech tapped may be stale: the loaded visit must still
// be that visit (same customer, day and property).
export function visitChangedSinceSchedule(visit, service) {
  const movedCustomer = service?.routedCustomerId && visit?.customerId
    && String(service.routedCustomerId) !== String(visit.customerId);
  const movedDay = service?.routedScheduledDate && visit?.scheduledDate
    && dayOf(service.routedScheduledDate) !== dayOf(visit.scheduledDate);
  return !!(movedCustomer || movedDay || propertyMoved(service, visit));
}

// The LIVE visit once loaded, so the tech sees whose property this
// completion records against.
export function customerNameOf(visit, service) {
  return visit?.customerName || service?.customerName || '';
}

// The sheet over the page: full screen on a phone, a dialog at desktop
// width. A tap on the backdrop dismisses it. `overlay` renders beside the
// dialog (a photo manager opened over the sheet); `hiddenProps` makes the
// dialog inert while it is up.
// `dialogClassName` (the lawn sheet): a class on the dialog, for its scoped look.
// `suspended` (owner 2026-10-09): the appointment details sheet is open over
// this visit. The sheet stays mounted, so everything entered is kept, but it is
// hidden and inert until Details closes.
// `details`: { open, disabled } for the contact row's Details button.
export function FastCompleteFrame({
  isMobile,
  dialogRef,
  titleId,
  onDismiss,
  hiddenProps,
  overlay,
  dialogClassName,
  suspended = false,
  details = null,
  onInputCapture,
  onChangeCapture,
  onClickCapture,
  confirmingDiscard = false,
  onKeepEditing,
  onDiscardAndClose,
  markDirty,
  draft: draftOptions,
  children,
}) {
  const draft = useSheetDraft(draftOptions);
  // The draft notes the sheet as it stood before the first tap or keystroke.
  const touched = (handler) => (event) => { draft?.touch(); handler?.(event); };
  const discard = () => { draft?.discard(); onDiscardAndClose(); };
  const portalClasses = useTechSurfacePortal();
  const reading = useState(NOT_READING);
  return createPortal(
    <>
    <UiSurface
      density="touch"
      {...(suspended ? { style: { display: 'none' }, 'aria-hidden': true, inert: '' } : {})}
      className={cn('tech-visit-surface tech-visit-overlay', isMobile && 'tech-visit-overlay--fullscreen', ...portalClasses)}
      onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) onDismiss(); }}
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn('tech-visit-dialog', isMobile && 'tech-visit-dialog--fullscreen', dialogClassName)}
        onInputCapture={touched(onInputCapture)}
        onChangeCapture={touched(onChangeCapture)}
        onClickCapture={touched(onClickCapture)}
        {...hiddenProps}
      >
        {confirmingDiscard && (
          <div
            role="alertdialog"
            aria-label="Discard unsaved visit changes"
            className="tech-visit-card tech-visit-discard-card"
          >
            <p className="tech-visit-section-title" style={{ marginBottom: 4 }}>Discard unsaved changes?</p>
            <p className="tech-visit-muted" style={{ marginBottom: 8 }}>Your entered notes, photos, or product amounts will be lost if you close now.</p>
            <div className="tech-visit-tile-grid tech-visit-tile-grid--2">
              <Button type="button" variant="ghost" className="tech-visit-action" onClick={onKeepEditing}>Keep editing</Button>
              <Button type="button" variant="primary" className="tech-visit-action tech-visit-primary" onClick={discard}>Discard &amp; close</Button>
            </div>
          </div>
        )}
        <div style={{ display: 'contents' }} {...(confirmingDiscard ? { 'aria-hidden': true, inert: '' } : {})}>
          <SheetEditedContext.Provider value={markDirty}>
            <CaptureReadingContext.Provider value={reading}>
              <VisitDetailsContext.Provider value={details}>
                <SheetDraftContext.Provider value={draft}>{children}</SheetDraftContext.Provider>
              </VisitDetailsContext.Provider>
            </CaptureReadingContext.Provider>
          </SheetEditedContext.Provider>
        </div>
      </section>
    </UiSurface>
    {overlay}
    </>,
    document.body,
  );
}

// Guards accidental backdrop / × / Escape dismissal once a tech has entered
// notes, amounts, or selections, while keeping untouched, blocked, failed, or
// already-saved sheets single-tap dismissible (Schedule & Dispatch audit P1-19).
export function useFastCompleteCloseGuard({ blocked = false, skipConfirm = false, skipWhen = null, onClose }) {
  const dirtyRef = useRef(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const skip = skipConfirm || (Array.isArray(skipWhen) && skipWhen.some(Boolean));

  useEffect(() => {
    if (blocked) setConfirmingDiscard(false);
  }, [blocked]);

  const markFormEdit = useCallback((event) => {
    const target = event?.target;
    if (!target) return;
    const tag = String(target.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT') {
      dirtyRef.current = true;
      return;
    }
    if (tag === 'INPUT' && String(target.type || '').toLowerCase() !== 'search') {
      dirtyRef.current = true;
    }
  }, []);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
  }, []);

  const markSelectionClick = useCallback((event) => {
    const btn = event?.target?.closest?.('button[aria-pressed], button[role="radio"], button[role="switch"], button.tech-product-remove');
    if (btn) dirtyRef.current = true;
  }, []);

  const requestClose = useCallback(() => {
    if (blocked) return;
    if (confirmingDiscard) {
      setConfirmingDiscard(false);
      return;
    }
    if (skip || !dirtyRef.current) {
      onClose();
      return;
    }
    setConfirmingDiscard(true);
  }, [blocked, confirmingDiscard, skip, onClose]);

  const onKeepEditing = useCallback(() => setConfirmingDiscard(false), []);
  const onDiscardAndClose = useCallback(() => {
    if (blocked) return;
    dirtyRef.current = false;
    setConfirmingDiscard(false);
    onClose();
  }, [blocked, onClose]);

  return {
    requestClose,
    frameProps: {
      markDirty,
      onInputCapture: markFormEdit,
      onChangeCapture: markFormEdit,
      onClickCapture: markSelectionClick,
      confirmingDiscard,
      onKeepEditing,
      onDiscardAndClose,
    },
  };
}

// Details opens the appointment details sheet on the schedule row the sheet was
// opened from. That row is trusted only once the live visit has loaded and
// matches it: while the context is loading or failed to load, the row is
// unverified, and when the visit drifted (customer, date, property, service or
// status: the sheet's blockedReason) it is stale. A cancel or move there would
// act on the current visit by id while showing the old one, so Details is
// withheld in all three cases, and once the visit is saved (`done`).
export function detailsHandler(ctx, onViewDetails, done) {
  return done || ctx?.loading || ctx?.loadError || ctx?.blockedReason ? undefined : onViewDetails;
}

// Whether a sheet's header offers the Full form: it could not open this visit, or the visit is not one it takes.
export const offersFullForm = (ctx) => !!(ctx.loadError || ctx.blockedReason);

// `fullFormOffered` (the pest sheet, owner 2026-10-08; every sheet, owner
// 2026-12-24): false hides the Full form button until the sheet itself says the visit needs the full form.
// The title is centred between Close and Full form; Details sits in the contact
// row (VisitDetailsContext, owner 2026-12-22).
// The customer's phone as (941) 555-0100; any other shape shows as stored.
function phoneLabel(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : String(phone || '').trim();
}

// `contact` (owner 2026-10-22): the customer's phone and email under the address, each a link
// (call, email). Absent or empty = no link; neither = no line.
const CONTACT_LINKS = [
  { key: 'phone', href: (value) => `tel:${value.replace(/[^\d+]/g, '')}`, label: () => 'Call', name: (value) => `Call ${phoneLabel(value)}` },
  { key: 'email', href: (value) => `mailto:${value}`, label: (value) => value },
];
const contactLinksOf = (contact, showNumber) => CONTACT_LINKS
  .map((link) => ({ ...link, value: String(contact?.[link.key] ?? '').trim() }))
  .filter((link) => link.value)
  .map((link) => (showNumber && link.key === 'phone' ? { ...link, label: phoneLabel, name: undefined } : link));

// The stop's gate and access codes in large digits under the contact lines
// (owner ruling 2026-10-26): the lines the day
// feed carries on the row (lib/schedule-access.js), the same ones the tech
// app's stop brief shows. A neighborhood code says so; one nobody has
// confirmed yet is amber and says "confirm on site". No codes = no block.
export function SheetAccessCodes({ service }) {
  const lines = accessLinesOf(service);
  if (!lines.length) return null;
  return (
    <div className={cn('tech-visit-access', lines.some((l) => l.unconfirmed) && 'is-unconfirmed')} aria-label="Access codes">
      {lines.map((line) => (
        <p key={line.key} className="tech-visit-access-line">
          <span className="tech-visit-access-label">{line.label}</span>
          <span className={line.codeLike ? 'tech-visit-access-code' : 'tech-visit-access-text'}>{line.value}</span>
          {line.neighborhood && (
            <span className={cn('tech-visit-access-tag', line.unconfirmed && 'is-warn')}>{line.unconfirmed ? 'confirm on site' : 'neighborhood'}</span>
          )}
        </p>
      ))}
    </div>
  );
}

// Keep the title and actions pinned. Long contact details and access codes
// scroll with the visit in Admin V2, including the report step.
export function VisitBody({ service, ctx, children, contact, showFieldContact = false, ...bodyProps }) {
  const admin = useAdminPortalShellClass();
  return (
    <div className="tech-visit-body" {...bodyProps}>
      {(admin || showFieldContact) && (
        <>
          {contact || <CompleteServiceContactBlock service={service} visit={ctx.visit} contact={ctx.contact} />}
          <SheetAccessCodes service={service} />
        </>
      )}
      <SheetDraftLine />
      {children}
    </div>
  );
}

/** One line saying the sheet's draft is kept, or came back. `testId`: the lawn sheet's own. */
export function DraftStatusNote({ restored, saved, testId = 'sheet-draft-status' }) {
  if (!restored && !saved) return null;
  return (
    <div role="status" data-testid={testId} className="tech-visit-muted" style={{ fontSize: 14, marginTop: 4 }}>
      {saved ? 'Draft saved on this device' : 'Draft restored'}
    </div>
  );
}

function SheetDraftLine() {
  const status = useSheetDraftStatus();
  return <DraftStatusNote restored={status === 'restored'} saved={status === 'saved'} />;
}

/** Every service's sheet has the one title (owner 2026-12-27); `title` is for a sheet that is not a service visit. No `service`: the
 *  body names the customer in both portals (lawn). */
export function SheetHeader({ titleId, title, service, visit, contact, done, locked, dictationPending, submitting, onFullForm, onClose, fullFormOffered = true, bodyContact = false }) {
  const compact = useAdminPortalShellClass() && bodyContact;
  const contactLinks = contactLinksOf(resolveHeaderContact(contact, service), keepsClassicCompleteSheet(service));
  return (
    <header className={cn('tech-visit-header tech-visit-header--centered', compact && 'tech-visit-header--compact')}>
      <div className="tech-visit-header-actions">
        {!done && fullFormOffered && (
          <Button variant="ghost" className="tech-visit-action" onClick={onFullForm} disabled={locked || dictationPending}>Full form</Button>
        )}
      </div>
      <h2 id={titleId} className="tech-visit-title">{title || (done ? 'Service complete' : 'Complete service')}</h2>
      <CloseButton className="tech-visit-action tech-visit-close" onClick={onClose} disabled={submitting} />
      {service && (compact ? (
        done && <div className="tech-visit-header-text"><CompleteServiceContactBlock service={service} visit={visit} contact={contact} /></div>
      ) : (
        <div className="tech-visit-header-text">
          <HeaderMetaLines
            service={service} visit={visit} customerName={customerNameOf(visit, service)}
            contactLinks={contactLinks} done={done}
          />
          {!done && <SheetAccessCodes service={service} />}
        </div>
      ))}
    </header>
  );
}

function SpotFlagReviewLink({ response }) {
  const flag = response?.fieldSpotFlag?.status === 'created' && getAdminUser()?.role === 'admin' ? response.fieldSpotFlag : null;
  if (!flag) return null;
  const href = flag.estimateId ? `/admin/estimates?editEstimateId=${encodeURIComponent(flag.estimateId)}` : (flag.leadId ? `/admin/leads?lead=${encodeURIComponent(flag.leadId)}` : null);
  if (!href) return null;
  return (
    <a className="ui-btn ui-btn-secondary tech-visit-action tech-visit-wide" href={href}>
      {flag.estimateId ? 'Estimate' : 'Lead'}
    </a>
  );
}

// With nothing left to do there is no finished screen: straight to the next service at this home, else the next visit.
function useStraightToNext(leaving, { service, onCompleted }) {
  const goneRef = useRef(false);
  useEffect(() => {
    if (!leaving || goneRef.current) return;
    goneRef.current = true;
    if (service?.driveway?.nextLabel && service.driveway.onOpenNextAfterSave) service.driveway.onOpenNextAfterSave();
    else onCompleted?.();
  }, [leaving]);
}

// Only what still needs someone (owner 2026-12-23): the header already names the visit, so with nothing left there is no card.
// `children` is the sheet's own lines.
function FinishedScreen({ service, notice, response, onCompleted, reviewCode = true, doneLabel = 'Next stop', children }) {
  const paidByTap = usePaidByTap(service?.id);
  const [texting, setTexting] = useState(false);
  const nextStop = texting ? { variant: 'secondary' } : { className: 'tech-visit-complete' }; // Send is the solid button then
  return (
    <div className="tech-visit-body" data-testid="fast-complete-sent">
      <div className="tech-visit-card empty:hidden [&>p:last-child]:!mb-0">
        {notice && <p className="tech-visit-muted tech-visit-status--warn" role="status">{notice}</p>}
        {children}
      </div>
      {reviewCode && paidByTap && <div className="tech-visit-card empty:hidden"><VisitReviewCode visitId={service?.id} texting={texting} setTexting={setTexting} /></div>}
      <div className="tech-visit-actions">
        <SpotFlagReviewLink response={response} />
        {service?.driveway?.nextLabel && service?.driveway?.onOpenNextAfterSave && (
          <Button className="tech-visit-action tech-visit-complete tech-visit-wide" onClick={() => service.driveway.onOpenNextAfterSave()}>
            {`Next: ${service.driveway.nextLabel} →`}
          </Button>
        )}
        <Button {...nextStop} className={cn('tech-visit-action tech-visit-wide', nextStop.className)} onClick={() => onCompleted?.()}>{doneLabel}</Button>
      </div>
    </div>
  );
}

// `left`: the payment screen was closed on a bill whose link the customer has. `leave` says so.
export const BillLeftContext = React.createContext({ left: false, leave: () => {} });

// `opened`: opened on purpose, so it waits for its bill. `stay`: something else is still running. `collects` and
// `followupBooking`: what this sheet offers here.
export function SavedView({ stay = false, opened = false, collects = true, followupBooking = false, ...view }) {
  usePaidByTap(view.service?.id); // a tap can land while this is open, and then the review code is left to do
  const [left, setLeft] = useState(false);
  const bill = useMemo(() => ({ left, leave: () => setLeft(true) }), [left]);
  const asks = collects && !left && view.service?.completionInvoiceAlreadySent !== true;
  const waits = stay || (opened && !left);
  const leaving = !waits && !view.notice && !finishedVisitNeeds(view.response, { visitId: view.service?.id, collects: asks, followupBooking });
  useStraightToNext(leaving, view);
  return (
    <BillLeftContext.Provider value={bill}>
      {leaving ? <div hidden data-testid="fast-complete-sent">{view.children}</div> : <FinishedScreen {...view} />}
    </BillLeftContext.Provider>
  );
}

// "Time on-site", as the full form's Complete service page shows it: a small
// label over the time since check-in, in hours and minutes. The page shows the card only when the visit has a check-in time, and so
// does this: no check-in time, no card. `onSiteAt` is that time (the on-site
// status-log entry, else checkInTime; see lib/on-site-time.js), passed by Dispatch.
// Shared by the lawn sheet and (with the Wrap-up) the Tree & Shrub sheet.
export function TimeOnSite({ since }) {
  const [elapsed, setElapsed] = useState(() => timeOnSiteText(since));
  useEffect(() => {
    setElapsed(timeOnSiteText(since));
    const iv = setInterval(() => setElapsed(timeOnSiteText(since)), 5000);
    return () => clearInterval(iv);
  }, [since]);
  if (!since) return null;
  return (
    <section className="tech-visit-choice-section tech-visit-on-site" aria-label="Time on-site">
      <h3 className="tech-visit-section-title">Time on-site</h3>
      <p className="tech-visit-on-site-time">{elapsed}</p>
    </section>
  );
}

// One tile — a real button, aria-pressed, 44px min touch target via the
// shared Button component's `touch` density.
export function Chip({ label, productId, pressed, onClick, className, disabled }) {
  return (
    <Button
      type="button"
      variant="secondary"
      className={cn('tech-visit-action tech-visit-product', className)}
      {...(pressed != null ? { 'aria-pressed': pressed } : {})}
      onClick={onClick}
      disabled={disabled}
    >
      {productId && <ProductPhotoById productId={productId} size={40} />}
      {label}
    </Button>
  );
}

// Unit-appropriate 1-tap preset amounts (zero keypad typing on routine fills).
export const QUICK_AMOUNTS_BY_UNIT = Object.freeze({
  gal: [0.5, 1, 2, 3],
  fl_oz: [1, 2, 4, 8],
  oz: [1, 2, 4, 8],
  g: [1, 2, 5, 10],
  lb: [1, 2, 5, 10],
  block: [1, 2, 4, 8],
  bait: [1, 2, 4, 8],
  each: [1, 2, 4, 8],
  unit: [1, 2, 4, 8],
});

export function quickAmountsForUnit(unit) {
  return QUICK_AMOUNTS_BY_UNIT[String(unit || '').toLowerCase()] || [];
}

function QuickAmountChips({ unit, blocks, value, disabled, onPick }) {
  const presets = quickAmountsForUnit(unit);
  if (!presets.length) return null;
  const labelUnit = blocks ? 'blocks' : unitLabel(unit);
  return (
    <SlideRow role="group" aria-label={`Quick amounts in ${labelUnit || 'units'}`}>
      {presets.map((preset) => {
        const text = String(preset);
        return (
          <Chip
            key={text}
            disabled={disabled}
            label={blocks ? blockText(preset) : `${text} ${labelUnit}`.trim()}
            pressed={String(value ?? '').trim() === text}
            onClick={() => onPick(text)}
          />
        );
      })}
    </SlideRow>
  );
}

function SuggestedDoseChip({ suggestedDose, value, amountUnit, disabled, onPick }) {
  if (!suggestedDose?.amount) return null;
  const unitText = unitLabel(suggestedDose.unit || amountUnit);
  const pressed = String(value ?? '').trim() === String(suggestedDose.amount)
    && (!suggestedDose.unit || amountUnit === suggestedDose.unit);
  return (
    <div className="tech-speed-chips" role="group" aria-label="Suggested dosage">
      <Chip
        disabled={disabled}
        label={`Use ${suggestedDose.amount}${unitText ? ` ${unitText}` : ''} · ${suggestedDose.label}`}
        pressed={pressed}
        onClick={() => onPick({
          totalAmount: String(suggestedDose.amount),
          ...(suggestedDose.unit ? { amountUnit: suggestedDose.unit } : {}),
        })}
      />
    </div>
  );
}

// "How much?" and its unit chips: the amount a row records, in the units its
// measure allows (lib/fast-complete-products.js: never mL).
// `oneUnit`: the product's one unit is named, with no other to pick.
export function AmountEntry({ id, row, locked, inputRef, onChange, quickAmounts = false, suggestedDose = null, oneUnit = false, label = 'How much?' }) {
  return (
    <div className={oneUnit ? 'tech-one-amount' : undefined}>
      <label htmlFor={id} className="tech-product-editor-label">{label}</label>
      <div className="tech-product-editor-amount">
        <Input
          ref={inputRef}
          id={id}
          className="tech-visit-control tech-product-amount-input"
          type="number"
          inputMode="decimal"
          min="0"
          step="any"
          disabled={locked}
          value={row.totalAmount ?? ''}
          onChange={(e) => onChange({ totalAmount: e.target.value })}
        />
        {oneUnit ? <span className="tech-visit-amount-label">{UNIT_CHOICES[row.dimension].find((choice) => choice.value === row.amountUnit)?.label}</span> : <div role="group" aria-label="Unit" className="tech-product-units">
          {UNIT_CHOICES[row.dimension].map((choice) => (
            <Chip disabled={locked} key={choice.value} className="tech-product-unit" label={choice.label} pressed={row.amountUnit === choice.value} onClick={() => onChange({ amountUnit: choice.value })} />
          ))}
        </div>}
      </div>
      {quickAmounts && <QuickAmountChips unit={row.amountUnit} blocks={row.dimension === 'block'} value={row.totalAmount} disabled={locked} onPick={(totalAmount) => onChange({ totalAmount })} />}
      <SuggestedDoseChip
        suggestedDose={suggestedDose}
        value={row.totalAmount}
        amountUnit={row.amountUnit}
        disabled={locked}
        onPick={onChange}
      />
    </div>
  );
}

// "Edit amounts": every product's amount in its own measure's units, and
// its rate. A label rate in mL is neither shown nor recorded (owner ruling
// 2026-09-27): rowRate leaves such a row without a rate unit.
// `inLine`: under the product's own line, which already names it, so the labels say only what the box is.
export function AmountRow({ row, rate, onChange, quickAmounts = false, suggestedDose = null, disabled = false, inLine = false, picture = null }) {
  const inputId = useId();
  const rateId = useId();
  const overLabel = rate.max != null && parseFloat(rate.rate) > rate.max;
  return (
    <div className="tech-visit-amount-block">
      <div className="tech-visit-amount-row">
        <label htmlFor={inputId} className="tech-visit-amount-label flex items-center gap-2">{picture}{inLine ? 'Amount' : row.name}</label>
        <Input
          id={inputId}
          className="tech-visit-control"
          type="number"
          inputMode="decimal"
          min="0"
          step="any"
          disabled={disabled}
          value={row.totalAmount ?? ''}
          // amountPicked: the tech's own entry, even when it equals the seeded amount
          onChange={(e) => onChange({ totalAmount: e.target.value, amountPicked: true })}
        />
        <select
          className="ui-control tech-visit-control"
          aria-label={`Unit for ${row.name}`}
          disabled={disabled}
          value={row.amountUnit}
          onChange={(e) => onChange({ amountUnit: e.target.value, amountPicked: true })}
        >
          {UNIT_CHOICES[row.dimension].map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
      </div>
      {quickAmounts && <QuickAmountChips unit={row.amountUnit} blocks={row.dimension === 'block'} value={row.totalAmount} disabled={disabled} onPick={(totalAmount) => onChange({ totalAmount, amountPicked: true })} />}
      <SuggestedDoseChip
        suggestedDose={suggestedDose}
        value={row.totalAmount}
        amountUnit={row.amountUnit}
        disabled={disabled}
        onPick={(patch) => onChange({ ...patch, amountPicked: true })}
      />
      {rate.rateUnit ? (
        <div className="tech-visit-amount-row">
          <label htmlFor={rateId} className="tech-visit-amount-label">{inLine ? 'Rate' : `${row.name} rate`}</label>
          <Input
            id={rateId}
            className="tech-visit-control"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            disabled={disabled}
            value={rate.rate ?? ''}
            onChange={(e) => onChange({ rateInput: e.target.value })}
          />
          <span className="tech-visit-amount-label">{unitLabel(rate.rateUnit)}</span>
        </div>
      ) : null}
      {overLabel && <ProductWarning><p className="tech-visit-warning" role="status">&gt; label max {rate.max}</p></ProductWarning>}
    </div>
  );
}

// The common lawn methods the sheets fall back to when the context offers none
// (an older server): the three every lawn visit uses, in screen order. The
// server's list (lawn-reservice-fast-context LAWN_METHODS) is the authority
// when it is there.
export const COMMON_LAWN_METHODS = [
  { value: 'spot_treatment', label: 'Spot treatment', common: true },
  { value: 'broadcast_spray', label: 'Broadcast spray', common: true },
  { value: 'granular_broadcast', label: 'Granular broadcast', common: true },
];

// A granular product, by what the catalog says: its formulation or category names granular ("Granule (G)",
// "Granular pre-emergent on fertilizer"), or its name carries the label's granular mark ("Arena 0.25G",
// "Headway G", a name with "Granular"). A water-dispersible mark (WG, WDG, WSG, WP, SP, DF) is not one. Same rule as
// the server's isGranularProduct (server/services/service-report/report-cleanup-1020.js).
const DISPERSIBLE = /water[- ]?(?:dispersible|soluble)|\b(?:WDG|WG|WSG|WP|SP|DF)\b/i;
const GRANULAR_FORMULATION = /granul|\(G\)|\bT?GR?\b/i;
// The G marks are case-sensitive so a gram amount ("16.6 g") never reads as granular.
const GRANULAR_G_WORD = /\b\d+(?:\.\d+)?\s?G\b|(?:^|\s)G(?=$|\s)/;
export const isGranularProduct = (product) => {
  const formulation = String(product?.formulation || '');
  const name = String(product?.name || '');
  if (DISPERSIBLE.test(formulation) || DISPERSIBLE.test(name)) return false;
  return GRANULAR_FORMULATION.test(formulation) || /granul/i.test(`${product?.category || product?.product_category || ''} ${name}`)
    || GRANULAR_G_WORD.test(name);
};

const SPRAY_METHODS = new Set(['broadcast_spray', 'foliar_spray', 'perimeter_spray']);

/**
 * The method a lawn row starts on: a granular product never starts on a spray method (the plan's,
 * the last visit's, or the visit's own default), it starts on Granular broadcast. Any other method
 * (spot treatment, soil drench) and every other product keep the method they had. A tech who then
 * picks another method is changing it, not taking a default.
 */
export function startMethodFor(product, method) {
  if (!method) {
    // One way to go down (a granule, a liquid feed): it starts there, with nothing to pick.
    const ways = methodsForProduct(product, 'lawn');
    return ways?.length === 1 ? ways[0] : method;
  }
  return isGranularProduct(product) && SPRAY_METHODS.has(normalizeApplicationMethod(method)) ? 'granular_broadcast' : method;
}

/**
 * The screen's ways that fit this product (shared/application-method.cjs), or all of them when the
 * catalog does not say what it is. `keep` are the row's own ways (the plan's, the one recorded or
 * picked), which always show.
 */
export function fittingChoices(choices, product, line, keep = [], unknown = choices) {
  const fit = methodsForProduct(product, line);
  const fitting = fit ? choices.filter((choice) => fit.includes(choice.value)) : [];
  const shown = fitting.length ? fitting : unknown;
  const extra = [...new Set(keep.filter(Boolean))].filter((value) => !shown.some((choice) => choice.value === value));
  return [...shown, ...extra.map((value) => choices.find((choice) => choice.value === value) || { value, label: methodLabel(value) })];
}

/** The context's method list, or the common three when it has none. */
export function methodChoicesOf(data) {
  const offered = (Array.isArray(data?.methods) ? data.methods : []).filter((choice) => choice?.value);
  return offered.length ? offered : COMMON_LAWN_METHODS;
}

// How a product went down. Two readings, shared by the two lawn sheets:
// `layout="chips"` (the lawn re-service sheet) puts the common methods as chips
// under "How" and the rest in a "More methods" select; `layout="select"` (the
// lawn sheet, owner 2026-10-05) is one dropdown with every method, the common
// ones first. `footnote` is the sheet's own line under the control, if any.
export function MethodSection({ row, methods, locked, onChange, footnote = null, layout = 'chips', label = 'How' }) {
  const methodId = useId();
  if (layout === 'select') {
    const ordered = [...methods.filter((choice) => choice.common), ...methods.filter((choice) => !choice.common)];
    const known = ordered.some((choice) => choice.value === row.method);
    return (
      <div className="tech-visit-amount-row tech-visit-method-row">
        <label htmlFor={methodId} className="tech-visit-amount-label">{label}</label>
        <Select
          id={methodId}
          aria-label={`Method for ${row.name}`}
          className="tech-visit-control"
          disabled={locked}
          value={known ? row.method : ''}
          onChange={(e) => { if (e.target.value) onChange({ method: e.target.value }); }}
        >
          {!known && <option value="">Choose a method</option>}
          {ordered.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </Select>
        {footnote && <p className="tech-visit-muted">{footnote}</p>}
      </div>
    );
  }
  // An older context without `common` shows every method as a button.
  const hasCommon = methods.some((choice) => choice.common);
  const common = hasCommon ? methods.filter((choice) => choice.common) : methods;
  const more = hasCommon ? methods.filter((choice) => !choice.common) : [];
  return (
    <div>
      <span id={methodId} className="tech-product-editor-label">How</span>
      <div role="group" aria-labelledby={methodId} className="tech-visit-tile-grid">
        {common.map((choice) => (
          <Chip disabled={locked} key={choice.value} label={choice.label} pressed={row.method === choice.value} onClick={() => onChange({ method: choice.value })} />
        ))}
      </div>
      {more.length > 0 && (
        <Select
          aria-label={`More methods for ${row.name}`}
          className="tech-visit-control"
          disabled={locked}
          value={more.some((choice) => choice.value === row.method) ? row.method : ''}
          onChange={(e) => { if (e.target.value) onChange({ method: e.target.value }); }}
        >
          <option value="">More methods</option>
          {more.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </Select>
      )}
      {footnote && <p className="tech-visit-muted">{footnote}</p>}
    </div>
  );
}

// A product tile's shell, shared by every sheet's tiles: the name, the detail
// line under it (an amount, "Tap if applied"), and the zero-stock flag. Each
// sheet decides its own detail text, the states that dim or mark the tile and
// its aria attributes (`ariaProps`: pressed for a toggle, expanded for a tile
// that opens an editor). `planned`: its gallons are the plan's, not tapped yet.
export function ProductTileButton({ tileRef, row, detail, off = false, added = false, editing = false, planned = false, pictureSize = 40, ariaProps, disabled, onClick }) {
  return (
    <Button
      ref={tileRef}
      type="button"
      variant="secondary"
      className={cn('tech-visit-action tech-visit-product tech-visit-product-tile', {
        'tech-visit-product--off': off,
        'tech-visit-product--added': added,
        'tech-visit-product--editing': editing,
        'tech-visit-product--planned': planned,
      })}
      disabled={disabled}
      onClick={onClick}
      {...ariaProps}
    >
      {/* Two lines on the tile (the amount never wraps apart from its unit);
          one name for assistive tech: "Taurus SC — 4 fl oz". */}
      {/* `pictures`: the products behind a line that is not one itself, such as a mix. */}
      <span className="flex gap-1 empty:hidden">{(row.pictures || [row.productId]).map((id) => <ProductPhotoById key={id} productId={id} size={pictureSize} />)}</span>
      <span className="tech-visit-product-name">{row.name}</span>
      <span className="sr-only"> — </span>
      <span className="tech-visit-product-amount">{detail}</span>
    </Button>
  );
}

export function OtherProductButton({ buttonRef, locked, onClick, hasPicker, expanded, popover }) {
  return (
    <div className="tech-product-other">
      <Button
        ref={buttonRef}
        type="button"
        variant="primary"
        className="tech-visit-action tech-visit-wide"
        disabled={locked}
        onClick={onClick}
        {...(hasPicker ? { 'aria-haspopup': 'dialog', 'aria-expanded': expanded } : {})}
      >
        + Other product
      </Button>
      {popover}
    </div>
  );
}

// "+ Other product" opens the product picker: a bottom sheet over the form
// on a phone, a popover under the button at desktop width. With no product
// list loaded it opens the full completion screen, as it always did.
// `commonProducts` is the picker's "Used most" list, already without the
// products the sheet starts with; `rows` are the products on the sheet.
// `inlineSearch`: a search box that
// lives in the Products section itself and adds a product on one tap, with no
// sheet to open. With no catalog it is null and the button's full-form hand-off stays.
export function useProductPicker({ products, commonProducts, rows, locked, isMobile, onFullForm, onPick, line }) {
  const buttonRef = useRef(null);
  const [open, setOpen] = useState(false);
  const hasCatalog = products.length > 0;
  useEffect(() => { if (locked) setOpen(false); }, [locked]);
  const onSheetIds = useMemo(() => new Set(rows.map((row) => String(row.productId))), [rows]);
  const shown = open && !locked;
  const picker = shown ? (
    <FastCompleteProductPicker
      variant={isMobile ? 'sheet' : 'popover'}
      {...(line ? { line } : {})}
      products={products}
      commonProducts={commonProducts}
      onSheetIds={onSheetIds}
      anchorRef={buttonRef}
      onPick={(product) => { setOpen(false); onPick(product); }}
      onClose={() => setOpen(false)}
    />
  ) : null;
  // One search box at a time: the picker has its own.
  const inlineSearch = hasCatalog && !shown ? (
    <FastCompleteProductPicker
      variant="inline"
      {...(line ? { line } : {})}
      products={products}
      commonProducts={commonProducts}
      onSheetIds={onSheetIds}
      locked={locked}
      onPick={onPick}
    />
  ) : null;
  const onClick = (event) => {
    if (!hasCatalog) {
      onFullForm?.();
      return;
    }
    // Safari never focuses a tapped button; the picker hands focus back here.
    event.currentTarget.focus();
    setOpen((was) => !was);
  };
  return {
    button: { buttonRef, locked, onClick, hasPicker: hasCatalog, expanded: shown },
    inlineSearch,
    popover: isMobile ? null : picker,
    sheet: isMobile ? picker : null,
    // What the phone sheet covers is out of reach until it closes.
    coverProps: shown && isMobile ? { 'aria-hidden': true, inert: '' } : {},
  };
}

// The reason sits above full-width actions, so neither squeezes the other on
// a phone or beside an extra action (`children`, e.g. "Check stock").
// `reasonInButton` (the lawn sheet): a short reason is the disabled button's
// own label instead of a line above it. `warnings`: lines that do not hold the button.
// The one button that finishes a visit, on every complete sheet (owner 2026-12-23).
export const SEND_LABEL = 'Send and finish';

export function CompleteFooter({ submission, missingReason: missing, warn, warnings = [], statusStrip, label, onSubmit, coverProps, children, reasonInButton = false, isAction = false }) {
  const [reading] = useContext(CaptureReadingContext);
  // A read comes first: what it finds may be what is missing.
  const missingReason = [reading.hold, missing].find(Boolean);
  return (
    <footer className="tech-visit-footer tech-visit-footer--stacked" {...coverProps}>
      {submission.error && <ActionFeedback error className="tech-visit-feedback tech-visit-error-banner">{submission.error}</ActionFeedback>}
      {submission.storageWarning && <ActionFeedback error className="tech-visit-feedback tech-visit-error-banner">{submission.storageWarning}</ActionFeedback>}
      {missingReason && !submission.failure && !reasonInButton && (
        <p className={cn('tech-visit-muted', warn && 'tech-visit-status--warn')} role="status">{missingReason}</p>
      )}
      {warnings.concat(reading.late).map((line) => <p key={line} className="tech-visit-status--warn" role="status">{line}</p>)}
      {statusStrip}
      <div className="tech-visit-actions">
        {children}
        <Button
          className="tech-visit-action tech-visit-complete tech-visit-wide"
          onClick={onSubmit}
          loading={submission.submitting}
          disabled={submission.recovering || submission.failure === 'terminal' || (!!missingReason && !submission.retryPending)}
        >
          {submission.storageBypassPending ? 'Send anyway' : submission.retryPending ? 'Retry' : reasonInButton && missingReason && !submission.failure ? missingReason : label}
        </Button>
      </div>
    </footer>
  );
}

// Nothing on a sheet is editable while it checks for a saved attempt, while
// a save is in flight, or while an attempt is unresolved or refused for good.
export function submissionHolds(submission) {
  return submission.recovering || submission.submitting || submission.stageBusy || !!submission.staged || submission.failure !== null;
}

// A refusal the server gave a recovered attempt stays on screen when the
// visit's live details cannot be shown (loading, unreadable or blocked);
// once they load, the form's footer carries it (GitHub Codex P2 on #5972).
export function refusalWithoutContext(submission, ctx) {
  if (submission.failure !== 'terminal' || !submission.error) return null;
  if (!(ctx.loading || ctx.loadError || ctx.blockedReason)) return null;
  return <ActionFeedback error className="tech-visit-feedback tech-visit-loading">{submission.error}</ActionFeedback>;
}

// A sheet opened only for a saved attempt (`recoveryOnly`): Today's off-route
// saved attempt's row, which holds only the visit id and the attempt's
// summary, and Today's assessment sheet, whose fresh completion is Dispatch's.
// Once the attempt is gone (discarded, or finished elsewhere), no fresh form
// shows. Past the saved-attempt view, an error is the server's refusal of its
// retry (refused for good, or a correctable rejection): its reason stays above
// the way back to the schedule. A rejected copy this device could not clear
// (`rejectedCopy`) stays here to discard, never to retry: with no form to fix
// it, nothing else would remove it.
const RECOVERY_ONLY_NOTICE = 'No saved completion is left for this visit. To complete it, close this and open the visit from its day on the schedule.';
const REJECTED_COPY_NOTICE = 'This device could not clear its saved copy of this completion. Discard it here, then open the visit from its day on the schedule.';
export function RecoveryOnlyView({ submission }) {
  return (
    <div className="tech-visit-body">
      {submission.error && <ActionFeedback error className="tech-visit-feedback">{submission.error}</ActionFeedback>}
      <ActionFeedback className="tech-visit-feedback">{submission.rejectedCopy ? REJECTED_COPY_NOTICE : RECOVERY_ONLY_NOTICE}</ActionFeedback>
      {submission.rejectedCopy && (
        <div className="tech-visit-actions">
          <Button type="button" variant="ghost" className="tech-visit-action tech-visit-wide" disabled={submission.submitting} onClick={submission.discard}>
            Discard saved retry
          </Button>
        </div>
      )}
    </div>
  );
}

// A reload may recover a committed request before (or even when) its live
// context can be read. The retry does not rebuild from that context: this
// compact view sends only the exact stored body when the tech taps Retry.
export function RecoveredCompletion({ submission }) {
  if (submission.prompt) {
    return (
      <div className="tech-visit-form-area">
        <div className="tech-visit-body">
          <div className={cn('tech-visit-card', 'tech-report-confirm')} role="alertdialog" aria-label="Before this goes out">
            <p className="tech-visit-section-title">Before this goes out</p>
            {String(submission.prompt.message || '').split('\n').filter(Boolean).map((line) => (
              <p key={line} className="tech-visit-muted">{line}</p>
            ))}
            {submission.error && <ActionFeedback error className="tech-visit-feedback">{submission.error}</ActionFeedback>}
            <div className="tech-visit-tile-grid">
              <Chip label="Go back" disabled={submission.submitting} onClick={submission.dismissPrompt} />
              <Chip label="Send as is" disabled={submission.submitting} onClick={submission.confirm} />
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (submission.failure === 'unreadable') {
    return (
      <div className="tech-visit-body">
        <ActionFeedback error className="tech-visit-feedback">{submission.error}</ActionFeedback>
        <div className="tech-visit-actions">
          <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={submission.recheck}>Retry</Button>
        </div>
      </div>
    );
  }
  const canRetry = submission.hasPendingBody() && submission.retryPending;
  // A request refused for good whose saved copy would not clear keeps it here
  // to discard, never to retry.
  const canDiscard = submission.hasPendingBody() && (submission.retryPending || submission.failure === 'terminal');
  return (
    <div className="tech-visit-form-area">
      <div className="tech-visit-body">
        <ActionFeedback className="tech-visit-feedback">
          {submission.pendingSummary
            ? `Saved completion: ${submission.pendingSummary}`
            : 'An unfinished completion is saved on this device.'}
        </ActionFeedback>
      </div>
      <CompleteFooter
        submission={submission}
        label="Retry completion"
        onSubmit={submission.retry}
        missingReason={submission.stageLoading ? 'Checking visit status…' : canRetry ? '' : 'Close and reopen this visit to make a new completion.'}
      >
        {canDiscard && (
          <Button type="button" variant="ghost" className="tech-visit-action tech-visit-wide" onClick={submission.discard}>
            Discard saved retry
          </Button>
        )}
      </CompleteFooter>
    </div>
  );
}

// `quietTitle`: the choices speak for themselves, so the title is for screen readers only.
export function ChoiceSection({ title, action, columns = 2, quietTitle = false, children }) {
  return (
    <section className={cn('tech-visit-choice-section', quietTitle && 'tech-visit-choice-section--quiet')}>
      {quietTitle ? <h3 className="sr-only">{title}</h3> : (
        <div className="tech-visit-section-head">
          <h3 className="tech-visit-section-title">{title}</h3>
          {action}
        </div>
      )}
      <div className={cn('tech-visit-tile-grid', `tech-visit-tile-grid--${columns}`)}>{children}</div>
    </section>
  );
}

// The visit note leads the sheet. The mic appends what the tech says; on a
// phone without speech recognition it records a clip for server transcription
// (DictationButton's upload fallback), and renders nothing where neither works.
// `children` (the report flow's photos, GATE_NOTE_BOX_PHOTOS) sit inside the
// note's box under the words; without them the note is exactly as before.
// `onClip` (voice fill on the report flow): the mic records and the clip goes to
// our own transcriber, which answers the words for this box.
// `micInside` (the lawn sheet): the mic sits in the box's bottom-right corner
// instead of beside it, and the box keeps clear padding so words never run under it.
// The note's box grows with its words (owner 2026-10-08: a dictated note ran
// past the three lines and its fourth line showed cut in half), up to
// NOTE_MAX_LINES whole lines; a longer note scrolls inside the box.
const NOTE_MAX_LINES = 10;
const ALWAYS_RESEND_WANTED = () => true;
function noteMaxHeight(el) {
  if (!el || typeof window === 'undefined') return undefined;
  const style = window.getComputedStyle(el);
  const px = (value) => parseFloat(value) || 0;
  const line = px(style.lineHeight) || px(style.fontSize) * 1.5;
  if (!line) return undefined;
  return Math.ceil(line * NOTE_MAX_LINES + px(style.paddingTop) + px(style.paddingBottom) + px(style.borderTopWidth) + px(style.borderBottomWidth));
}

export function VisitNote({
  note, onChange, onDictated, onDictationPending, serviceId, locked, onClip, noteClip, children,
  micInside = false, addPhoto = null, placeholder = 'What did you do?', onBlur,
}) {
  const noteId = useId();
  const noteRef = useRef(null);
  const [talking, setTalking] = useState(false);
  const maxHeight = useCallback(() => noteMaxHeight(noteRef.current), []);
  useAutoGrowTextarea(noteRef, note, maxHeight);
  const text = (
    <Textarea
      ref={noteRef}
      id={noteId}
      data-own-mic="true"
      className="tech-visit-control"
      rows={micInside ? 1 : 3}
      value={note}
      disabled={locked}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
      placeholder={placeholder}
    />
  );
  return (
    <section className="tech-visit-choice-section">
      {/* The box's own placeholder asks for the note, so its title is for screen readers only (owner 2026-12-24). */}
      <h3 className="sr-only"><label htmlFor={noteId}>Tell me about the visit</label></h3>
      <div className={cn('tech-visit-note-row', micInside && 'tech-visit-note-row--inside')}>
        {micInside ? (
          // The mic and the photo plus sit in the text area's own corner while the box is in use, so photos in the box
          // (children) never run under them. `addPhoto`: { onAdd, disabled }, on a sheet with photos in the box.
          (() => {
            const field = (
              <div className="tech-visit-note-field tech-tap">
                <WavesFace className="tech-visit-note-face text-ink-tertiary" />
                {text}
                <TapTools busy={talking} className="tech-visit-note-mic">
                  {addPhoto && !talking && (
                    <button type="button" className="ui-mic u-focus-ring" style={{ '--mic-size': '40px' }} title="Add a photo" aria-label="Add a photo" disabled={addPhoto.disabled} onClick={addPhoto.onAdd}>
                      <Plus size={22} aria-hidden />
                    </button>
                  )}
                  <DictationButton onAppend={onDictated} onPendingChange={onDictationPending} onActiveChange={setTalking} size={40} title="Talk about the visit" disabled={locked || Boolean(noteClip?.retrying)} uploadServiceId={serviceId} clipHandler={onClip} resendWanted={ALWAYS_RESEND_WANTED} />
                </TapTools>
              </div>
            );
            return children ? <div className="tech-visit-note-box">{field}{children}</div> : field;
          })()
        ) : (
          <>
            <DictationButton onAppend={onDictated} onPendingChange={onDictationPending} size={48} title="Talk about the visit" disabled={locked} uploadServiceId={serviceId} clipHandler={onClip} resendWanted={ALWAYS_RESEND_WANTED} pillPosition="after" />
            {children ? <div className="tech-visit-note-box">{text}{children}</div> : text}
          </>
        )}
      </div>
      <NoteDictationAssist clip={noteClip} locked={locked} />
    </section>
  );
}

// The tip library, read on its own: the picker is optional, so a slow or
// failed read never holds the sheet. null until it arrives, and when the
// read fails or the tips gate is off. `refreshKey` reads it again when it
// changes (the lawn sheet passes its confirmed assessment, which re-ranks the
// list). A re-read that FAILS keeps the tips on screen; one that answers
// unavailable (the tips gate went off) clears them, since the server would drop
// the pick.
export function useTipLibrary({ base, request, refreshKey = null }) {
  const [library, setLibrary] = useState(null);
  useEffect(() => {
    let active = true;
    request(`${base}/tech-tips`)
      .then((data) => { if (active) setLibrary(data?.available === true ? data : null); })
      .catch(() => {});
    return () => { active = false; };
  }, [base, request, refreshKey]);
  return library;
}

// One tip per service visit: a library pick OR the tech's own line, never
// both. null when the picker never loaded, so nothing the tech could not see
// freezes onto the report.
export function techTipsOf({ tipId, customTip }, tipsAvailable) {
  if (!tipsAvailable) return null;
  const custom = customTip.trim();
  return custom ? { ids: [], custom } : { ids: tipId ? [tipId] : [], custom: null };
}

// What the picker says beside a tip: already covered by the customer's
// saved settings, or when it last went out to this customer.
function tipMark(tip, library) {
  if (tip.condition === 'irrigation_on_file' && library?.conditions?.irrigation_on_file === true) return 'already on file';
  const day = library?.lastSent?.[tip.id];
  return day ? techTipSentLabel(day) : null;
}

// The one tip or post picked, with its × in the corner (owner 2026-12-24).
export function PickedCard({ removeLabel, locked, onRemove, children }) {
  return (
    <div className="tech-visit-tip-list tech-picked">
      {children}
      <Button type="button" variant="ghost" className="tech-visit-action tech-visit-close tech-picked-remove" aria-label={removeLabel} disabled={locked} onClick={onRemove}>×</Button>
    </div>
  );
}

function TipOption({ tip, library, pressed, locked, onPick, fullCopy = false }) {
  const preview = fullCopy ? String(tip.copy || '').trim() : techTipSubtext(tip.copy);
  return (
    <Button
      type="button"
      variant="secondary"
      className="tech-visit-action tech-visit-tip"
      aria-pressed={pressed}
      onClick={() => onPick(tip.id)}
      disabled={locked}
    >
      <span>
        {tip.label}
        <span className="tech-visit-tip-copy">{[preview, tipMark(tip, library)].filter(Boolean).join(' · ')}</span>
      </span>
    </Button>
  );
}

// One tip per service visit, found the way the blog post is (owner 2026-10-12):
// no tip is listed until the tech searches, a search reads the whole library
// (the visit's list and `library.more`), and a pick shows alone with its ×.
// The tech's own line stays behind "Write your own". Only the id (or the typed
// line) goes on the wire; the server resolves and freezes the copy.
// `quiet` (the lawn sheet): no "Search tips" label and no "Pick 1 (optional)"
// hint; the search box keeps its name as an aria-label and the section keeps the
// hint as its aria-description. The one-tip limit is unchanged.
// Two mics on one sheet (the note's and the tip's own line) report one
// "dictating" state up: the sheet holds Complete while either records. Each
// source has its own setter, so one mic stopping never clears the other.
export function useDictationSources(onDictationPending) {
  const pending = useRef({ note: false, tip: false });
  const report = useCallback((key, on) => {
    pending.current[key] = !!on;
    onDictationPending?.(pending.current.note || pending.current.tip);
  }, [onDictationPending]);
  const note = useCallback((on) => report('note', on), [report]);
  const tip = useCallback((on) => report('tip', on), [report]);
  return { note, tip };
}

// The tech's own line. With `mic`, the note's microphone sits beside it and
// each dictated chunk joins what is already on the line.
function OwnTipField({ customTip, onCustom, locked, mic }) {
  const ownRef = useRef({ customTip, onCustom });
  ownRef.current = { customTip, onCustom };
  // Stable for the mic.
  const appendOwn = useCallback((text) => {
    const said = String(text || '').trim();
    const own = ownRef.current;
    if (said) own.onCustom(own.customTip.trim() ? `${own.customTip.trimEnd()} ${said}` : said);
  }, []);
  const ownId = useId();
  const field = (
    <Input id={ownId} data-own-mic={mic ? "true" : undefined} className="tech-visit-control" value={customTip} maxLength={CUSTOM_TIP_MAX_CHARS} onChange={(e) => onCustom(e.target.value)} placeholder="Goes on the report as a note from you" />
  );
  return (
    <>
      {mic ? (
        // Field labels its one child; here the label must name the box, not the row.
        <div className="ui-field tech-visit-field">
          <label className="ui-label" htmlFor={ownId}>Your own tip (one sentence)</label>
          <div className="tech-visit-note-row tech-visit-tip-own-row">
            <DictationButton onAppend={appendOwn} onPendingChange={mic.onPendingChange} size={48} title="Say your own tip" disabled={locked} uploadServiceId={mic.serviceId} clipHandler={mic.onClip} resendWanted={ALWAYS_RESEND_WANTED} pillPosition="after" />
            {field}
          </div>
        </div>
      ) : (
        <Field label="Your own tip (one sentence)" className="tech-visit-field">{field}</Field>
      )}
      {customTip.length > CUSTOM_TIP_MAX_CHARS && (
        <p className="tech-visit-muted tech-visit-status--warn" role="status">Too long. Keep it to one sentence, {CUSTOM_TIP_MAX_CHARS} characters.</p>
      )}
      {mic?.error && <p className="tech-visit-muted tech-visit-status--warn" role="status">{mic.error}</p>}
    </>
  );
}

// `mic` (optional): the note's own microphone on the tech's own line, so the
// line is spoken the way the visit note is (owner 2026-10-09): `serviceId`,
// `onClip` (our own transcriber, where the sheet's note uses it),
// `onPendingChange`, `error`.
// Search-only before typing (owner rulings 2026-10-12 & 2026-12-19): no pre-listed
// tip chips above the search box; section heading is "Tips".
function TipBrowsePanel({ library, query, q, results, serviceId, locked, onQuery, onPick }) {
  return (
    <>
      <TapBar title="Tips" label="Search tips" value={query} locked={locked} serviceId={serviceId} onChange={onQuery} />
      <div className="tech-visit-tip-list">
        {results.map((tip) => (
          <TipOption key={tip.id} tip={tip} library={library} pressed={false} locked={locked} onPick={onPick} />
        ))}
        {!!q && !results.length && <p className="tech-visit-muted">No tips match.</p>}
      </div>
    </>
  );
}

function TipFooterControls({ showWriteOwn, writingOwn, customTip, locked, mic, onWriteOwn, onCustom }) {
  return (
    <>
      {showWriteOwn && (
        <div className="tech-visit-tile-grid">
          <Chip disabled={locked} label="Write your own" onClick={onWriteOwn} />
        </div>
      )}
      {writingOwn && <OwnTipField customTip={customTip} onCustom={onCustom} locked={locked} mic={mic} />}
    </>
  );
}

export function TipSection({ library, tipId, customTip, locked, onPick, onCustom, quiet = false, mic = null, allowCustom = false }) {
  const [query, setQuery] = useState('');
  const [writing, setWriting] = useState(false);
  const q = query.trim().toLowerCase();
  const everyTip = useMemo(
    () => [...(library?.groups || []).flatMap((group) => group.tips || []), ...(library?.more || [])],
    [library],
  );
  const picked = tipId ? everyTip.find((tip) => tip.id === tipId) : null;
  const results = q ? rankTechTips(everyTip, q) : [];
  const writingOwn = Boolean((allowCustom && writing) || customTip);
  return (
    <section className="tech-visit-choice-section" aria-label="Tips" {...(quiet ? { 'aria-description': 'Pick 1 (optional)' } : {})}>
      {/* The search bar carries the title until a tip is picked. */}
      <div className={picked ? 'tech-visit-section-head' : 'sr-only'}>
        <h3 className="tech-visit-section-title">Tips</h3>
      </div>
      {picked ? (
        <PickedCard removeLabel="Remove tip" locked={locked} onRemove={() => onPick(picked.id)}>
          <TipOption tip={picked} library={library} pressed locked={locked} onPick={onPick} fullCopy />
        </PickedCard>
      ) : (
        <TipBrowsePanel library={library} query={query} q={q} results={results} serviceId={mic?.serviceId} locked={locked} onQuery={setQuery} onPick={onPick} />
      )}
      <TipFooterControls
        showWriteOwn={allowCustom && !writingOwn}
        writingOwn={writingOwn}
        customTip={customTip}
        locked={locked}
        mic={mic}
        onWriteOwn={() => setWriting(true)}
        onCustom={onCustom}
      />
    </section>
  );
}
