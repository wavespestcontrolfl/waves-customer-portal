// admin-ui-standard: v1
import VisitPriceSheet from './VisitPriceSheet';
import VisitCorrectionSheet from './VisitCorrectionSheet';
import VisitSheet from './VisitSheet';
import { seriesScopeSaveNotice, showScheduleSaveNotice } from './ScheduleSaveNotice';
// Service-line edit sheet opened from MobileCheckoutSheet per IMG_3730.
// Lets the tech adjust the scheduled service mid-visit: tier (visit
// cadence label), price override, staff assignment, duration, notes.
//
// Save → PUT /admin/schedule/:id/update-details (same endpoint the V1
// EditServiceModal uses, so the server side already understands every
// field sent here). Parent refetches the schedule on success so the
// checkout sheet's totals reflect the change.

import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { Button, Field, FormGrid, Input, Select, SwitchRow, Textarea } from '../ui';
import { createPortal } from 'react-dom';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { apiErrorMessage } from './seriesMove';
import AutoDispatchLockSwitch, { lockSaveFields, lockSeed } from './AutoDispatchLockSwitch';
import { initialEditableServiceNotes, ScheduleAppointmentNoteField } from './ScheduleAppointmentNoteField';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      ...(options.headers || {}),
    },
  }).then(async (r) => {
    if (!r.ok) throw Object.assign(new Error(await r.text().catch(() => `${r.status}`)), { status: r.status });
    return r.json().catch(() => ({}));
  });
}

// The cadences a visit's name can carry. A label is saved in the name as it reads here.
// "Monthly" is a visit cadence, never a billing term (owner ruling 2026-09-01:
// never bill monthly). Visits stamped by the old "Billed Monthly" label still
// match the monthly pattern; "Bi-Monthly" does not.
const TIER_OPTIONS = [
  { key: 'monthly',    label: 'Monthly',          pattern: /^(?!.*bi[-\s]?monthly).*monthly/i },
  { key: 'bimonthly',  label: 'Bi-Monthly',       detail: 'Every 2 months', pattern: /bi[-\s]?monthly/i },
  { key: 'quarterly',  label: 'Quarterly',        pattern: /quarterly/i },
  { key: 'semiannual', label: 'Semiannual',       pattern: /semi[-\s]?annual/i },
  { key: 'one_time',   label: 'One-Time Service', pattern: /(one[-\s]?time|single|initial)/i },
];

// A visit's repeat (scheduled_services.recurring_pattern) as the tier it is.
// Repeats with no row here (weekly, every 4 months, annual, custom…) have none.
const PATTERN_TIERS = {
  monthly: 'monthly',
  monthly_nth_weekday: 'monthly',
  seasonal_feb_oct: 'monthly',
  bimonthly: 'bimonthly',
  quarterly: 'quarterly',
  semiannual: 'semiannual',
  one_time: 'one_time',
};

function inSeries(service) {
  return !!(service?.isRecurring || service?.recurringParentId || service?.recurring_parent_id);
}

// The tier the sheet opens on: the cadence the visit's label names, else its
// repeat (the day feed's label usually drops the cadence: "Pest Control"),
// else One-Time for a visit with no series. null when no row fits, and then
// no row is selected.
function detectTier(service) {
  const serviceType = service?.serviceType || '';
  for (const opt of TIER_OPTIONS) {
    if (opt.pattern.test(serviceType)) return opt.key;
  }
  const pattern = service?.recurringPattern || service?.recurring_pattern;
  if (pattern) return PATTERN_TIERS[pattern] || null;
  return inSeries(service) ? null : 'one_time';
}

// The label without its cadence, so a new pick reads "<base> — <tier>": an
// old "Billed Monthly" goes whole, and so does the em dash the sheet's own
// stamp leaves behind.
function baseServiceName(serviceType) {
  if (!serviceType) return 'Service';
  return serviceType
    .replace(/\b((billed\s+)?monthly|bi[-\s]?monthly|quarterly|semi[-\s]?annual|one[-\s]?time|single|initial)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[-|–—]\s*$/g, '')
    .trim() || serviceType;
}

// The Price field as the save posts it (undefined = no price is sent).
function parsePriceInput(value) {
  return value !== '' && !isNaN(parseFloat(value)) ? parseFloat(value) : undefined;
}

function makeInitialEditSnapshot(service, tier, autoDispatchLocked) {
  return {
    tier,
    price: service?.estimatedPrice != null ? String(service.estimatedPrice) : '',
    technicianId: service?.technicianId || '',
    duration: service?.estimatedDuration || 30,
    notes: initialEditableServiceNotes(service),
    autoDispatchLocked,
  };
}

function isServiceEditDirty(initial, current) {
  return current.tier !== initial.tier
    || current.price !== initial.price
    || String(current.technicianId || '') !== String(initial.technicianId || '')
    || Number(current.duration) !== Number(initial.duration)
    || current.notes !== initial.notes
    || current.autoDispatchLocked !== initial.autoDispatchLocked;
}

// Edit appointment's two price/service scopes, posted as priceServiceScope.
const PRICE_SCOPE_OPTIONS = [
  { key: 'this_only', label: 'This appointment only' },
  { key: 'following', label: 'This and following appointments' },
];

// priceOnly: a technician's sheet, which holds the price and the reason for it, or what can still be put right on a finished visit.
export default function MobileServiceEditSheet({ priceOnly = false, ...props }) {
  if (!props.service) return null;
  const theirs = String(props.service.status || '').toLowerCase() === 'completed' ? VisitCorrectionSheet : VisitPriceSheet;
  const Sheet = priceOnly ? theirs : MobileServiceEditModal;
  return <Sheet key={props.service.id} {...props} />;
}

function useServiceEditClose(serviceId, savingRef, onClose) {
  const { ask, dialog } = useAdminDialogs(serviceId);
  const close = async (dirty) => {
    if (savingRef.current) return;
    if (dirty && !(await ask('Discard unsaved service changes?', {
      title: 'Unsaved changes', confirmLabel: 'Discard changes', cancelLabel: 'Keep editing',
    }))) return;
    if (!savingRef.current) onClose?.();
  };
  return { close, dialog };
}

// A pick renames the visit and nothing else (see handleSave), so the heading says what it does not change.
function VisitNameChoice({ tier, onChange }) {
  const labelId = useId();
  return (
    <div>
      <h3 id={labelId} className="m-0 text-14 font-semibold text-ink-primary">Visit name, not how often it repeats</h3>
      <div role="group" aria-labelledby={labelId}>
        {TIER_OPTIONS.map((opt) => (
          <SwitchRow key={opt.key} label={opt.label} detail={opt.detail} checked={tier === opt.key} onChange={() => onChange(opt.key)} />
        ))}
      </div>
    </div>
  );
}

// A price change always goes to one of these, so only turning one on does something.
function PriceScopeChoice({ scope, onChange }) {
  const labelId = useId();
  return (
    <div>
      <h3 id={labelId} className="m-0 text-14 font-semibold text-ink-primary">Apply price change to</h3>
      <div role="group" aria-labelledby={labelId}>
        {PRICE_SCOPE_OPTIONS.map((opt) => (
          <SwitchRow key={opt.key} label={opt.label} checked={scope === opt.key} onChange={() => onChange(opt.key)} />
        ))}
      </div>
    </div>
  );
}

const staffName = (tech) => tech.name || tech.fullName || `Tech #${tech.id}`;

// Someone on the visit who is not in the list (an inactive technician) stays on it until another is picked.
function StaffField({ service, technicians, value, onChange }) {
  const assigned = service.technicianId;
  const unlisted = assigned && !technicians.some((tech) => String(tech.id) === String(assigned));
  const staff = unlisted ? [{ id: assigned, name: service.technicianName }, ...technicians] : technicians;
  return (
    <Field label="Staff">
      <Select value={String(value || '')} onChange={(e) => onChange(staff.find((tech) => String(tech.id) === e.target.value)?.id || '')}>
        <option value="">Unassigned</option>
        {staff.map((tech) => <option key={tech.id} value={String(tech.id)}>{staffName(tech)}</option>)}
      </Select>
    </Field>
  );
}

function SharedStopAsk({ saving, onAnswer }) {
  return (
    <div role="group" aria-label="This stop has more than one service" className="space-y-3 text-14 text-ink-primary">
      <div className="font-medium">This stop has more than one service. Nothing was changed.</div>
      <div className="grid grid-cols-2 gap-2">
        <Button disabled={saving} onClick={() => onAnswer('together')}>Change the whole stop</Button>
        <Button disabled={saving} onClick={() => onAnswer('separate')}>Separate this service</Button>
      </div>
    </div>
  );
}

function MobileServiceEditModal({
  desktopVisible = false,
  service,
  technicians = [],
  onClose,
  onSaved,
}) {
  const [tier, setTier] = useState(() => detectTier(service));
  // The tier the sheet opened with — only a tier the tech actually changes
  // may rewrite the stored service type (see handleSave).
  const initialTier = useRef(detectTier(service));
  const [price, setPrice] = useState(() => {
    const p = service?.estimatedPrice;
    return p != null ? String(p) : '';
  });
  const [technicianId, setTechnicianId] = useState(() => service?.technicianId || '');
  const [duration, setDuration] = useState(() => service?.estimatedDuration || 30);
  const [notes, setNotes] = useState(() => initialEditableServiceNotes(service));
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState(null);
  const [sharedStopAsk, setSharedStopAsk] = useState(false);
  // Auto-dispatch lock: recurring occurrences only. Sent with the save as the
  // box's value and the value it opened with; the server acts only on a flip.
  const autoDispatchLockedSeed = lockSeed(service);
  const [autoDispatchLocked, setAutoDispatchLocked] = useState(autoDispatchLockedSeed);
  // "Apply price change to": the choice Edit appointment offers, under the
  // same conditions — a BASE-series row (boosters share recurring_parent_id
  // but carry is_recurring=false and their own pricing; one-offs have no
  // series), the server's go-ahead (series-summary canScopeSheetPrice: dark
  // behind GATE_SERVICE_SHEET_PRICE_SCOPE + GATE_EDIT_APPT_PRICE_SERVICE_SCOPE),
  // and a price that differs from the one the sheet opened with. Fails closed
  // like Edit appointment: while the summary loads, or when it cannot be read,
  // there is no choice and the save posts no scope. This visit only is the
  // default: a series-wide reprice is an explicit pick, never a default.
  const openedPrice = useRef(parsePriceInput(service?.estimatedPrice != null ? String(service.estimatedPrice) : ''));
  const serviceHasSeries = inSeries(service);
  const isBaseSeriesRow = !!(service?.isRecurring ?? service?.is_recurring);
  const [seriesSummary, setSeriesSummary] = useState(null);
  const [priceScope, setPriceScope] = useState('this_only');
  useEffect(() => {
    if (!service?.id || !serviceHasSeries || !isBaseSeriesRow) return undefined;
    let cancelled = false;
    adminFetch(`/admin/schedule/${service.id}/series-summary`)
      .then((data) => { if (!cancelled && data?.series) setSeriesSummary(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [service?.id, serviceHasSeries, isBaseSeriesRow]);
  const currentPrice = parsePriceInput(price);
  const priceChanged = currentPrice !== undefined
    && (openedPrice.current === undefined || Math.abs(currentPrice - openedPrice.current) >= 0.005);
  const priceScopeActive = serviceHasSeries && isBaseSeriesRow
    && seriesSummary?.canScopeSheetPrice === true && priceChanged;

  const baseName = useMemo(() => baseServiceName(service?.serviceType), [service?.serviceType]);
  const headerTitle = service?.serviceType || 'Service';

  const initialSnapshot = useRef(makeInitialEditSnapshot(service, initialTier.current, autoDispatchLockedSeed));

  const { close, dialog } = useServiceEditClose(service.id, savingRef, onClose);
  const requestClose = () => close(isServiceEditDirty(initialSnapshot.current, {
    tier, price, technicianId, duration, notes, autoDispatchLocked,
  }));

  // `comboMove`: the answer to the shared-stop question below, when asked.
  async function handleSave(comboMove) {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    setSharedStopAsk(false);
    const tierOpt = TIER_OPTIONS.find((o) => o.key === tier);
    // A plain price/notes/staff edit used to re-label the visit with the
    // default tier on every save (then labelled "Billed Monthly"). The stored
    // service type is only rewritten when the tech picked a different tier;
    // otherwise the key is omitted and the server keeps what it has, an old
    // "<base> — Billed Monthly" stamp included (it still opens as Monthly).
    const tierChanged = tier !== initialTier.current;
    const nextServiceType = tierChanged && tierOpt ? `${baseName} — ${tierOpt.label}` : undefined;
    const parsedPrice = parsePriceInput(price);
    try {
      const result = await adminFetch(`/admin/schedule/${service.id}/update-details`, {
        method: 'PUT',
        body: JSON.stringify({
          scheduledDate: service.scheduledDate
            ? String(service.scheduledDate).split('T')[0]
            : undefined,
          windowStart: service.windowStart,
          windowEnd: service.windowEnd,
          ...lockSaveFields(service, autoDispatchLocked, { hasWindowStart: Boolean(service.windowStart) }),
          serviceType: nextServiceType,
          estimatedDuration: Number(duration) || 30,
          technicianId: technicianId || null,
          notes,
          estimatedPrice: parsedPrice,
          price: parsedPrice != null ? String(parsedPrice) : undefined,
          // Only while the choice is on screen; the same pick rides the
          // shared-stop re-save below (handleSave(comboMove)).
          priceServiceScope: priceScopeActive ? priceScope : undefined,
          comboMove: comboMove || undefined,
        }),
      });
      // The whole stop could not be reassigned after the rest saved.
      // The same three outcomes the Edit appointment form reports: partly
      // done, not confirmed, or refused. Never "not changed" for the first two.
      const stopMove = result?.comboMove;
      if (stopMove && stopMove.moved !== true) {
        const reason = stopMove.needsAttention?.message || stopMove.error || 'Check the schedule.';
        showScheduleSaveNotice(stopMove.needsAttention
          ? `The other changes were saved. ${reason}`
          : stopMove.moved === null
            ? `The other changes were saved. The technician change did not confirm, so the stop may or may not have changed: check the schedule. (${reason})`
            : `The other changes were saved, but the stop's technician was not changed: ${reason}`);
      }
      // Advisory schedule-overlap notes — the save committed (conflicts no
      // longer block admin edits); say what now stacks before closing.
      // ...including the ones a whole-stop change returns on its own answer.
      const savedWarnings = [
        ...(Array.isArray(result?.warnings) ? result.warnings : []),
        ...(result?.comboMove?.moved === true && Array.isArray(result.comboMove.warnings) ? result.comboMove.warnings : []),
      ];
      if (savedWarnings.length) {
        showScheduleSaveNotice(`Saved.\n\n${savedWarnings.join('\n\n')}`);
      }
      const scopeNotice = seriesScopeSaveNotice(result);
      if (scopeNotice) showScheduleSaveNotice(scopeNotice);
      savingRef.current = false;
      setSaving(false);
      onSaved?.();
    } catch (e) {
      // A technician change on a stop shared by two or more services is
      // refused until someone chooses (nothing separates unchosen): ask here.
      if (!comboMove && /"code"\s*:\s*"VISIT_EDIT_SCHEDULE_UNSUPPORTED"/.test(String(e?.message || ''))) {
        setSharedStopAsk(true);
        savingRef.current = false;
        setSaving(false);
        return;
      }
      // A whole-stop or separate save that got no answer at all may still
      // have gone through (split, reassignment, customer text).
      if (comboMove && e?.status == null) {
        setError('The save did not confirm, so it may or may not have gone through. Close this and check the schedule before you save again.');
        savingRef.current = false;
        setSaving(false);
        return;
      }
      // The inline helper throws the raw JSON body as the message — show the
      // server's own sentence (a refused collective move names what it needs).
      setError(apiErrorMessage(e, 'Failed to save'));
      savingRef.current = false;
      setSaving(false);
    }
  }

  return createPortal(
    <VisitSheet title={headerTitle} onClose={requestClose} busy={saving}
      action={<Button disabled={saving || Boolean(dialog)} onClick={() => handleSave()}>{saving ? 'Saving…' : 'Save'}</Button>}
      className={`z-[115] overflow-y-auto ${desktopVisible ? '' : 'md:hidden'}`}>
      {dialog}
      <div className="mx-auto max-w-[560px] space-y-4 px-4 pt-4 pb-[calc(140px+env(safe-area-inset-bottom,0px))]">
        <VisitNameChoice tier={tier} onChange={setTier} />
        <FormGrid>
          <Field label="Price ($)">
            <Input inputMode="decimal" value={price} placeholder="0.00" onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ''))} />
          </Field>
          <Field label="Duration (minutes)">
            <Input type="number" inputMode="numeric" min="0" step="5" value={duration} onChange={(e) => setDuration(e.target.value)} />
          </Field>
        </FormGrid>
        {priceScopeActive && <PriceScopeChoice scope={priceScope} onChange={setPriceScope} />}
        <StaffField service={service} technicians={technicians} value={technicianId} onChange={setTechnicianId} />
        <AutoDispatchLockSwitch service={service} checked={autoDispatchLocked} onChange={setAutoDispatchLocked} disabled={saving} />
        <Field label="Notes">
          <ScheduleAppointmentNoteField as={Textarea} rows={3} value={notes} service={service} disabled={saving} onChange={setNotes}
            hintClassName="mt-1 text-14 text-ink-secondary" />
        </Field>
        {sharedStopAsk && <SharedStopAsk saving={saving} onAnswer={handleSave} />}
        {error && <div role="alert" className="text-14 text-alert-fg">{error}</div>}
      </div>
    </VisitSheet>,
    document.body,
  );
}
