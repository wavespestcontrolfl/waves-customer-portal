import { seriesScopeSaveNotice, showScheduleSaveNotice } from './ScheduleSaveNotice';
// Service-line edit sheet opened from MobileCheckoutSheet per IMG_3730.
// Lets the tech adjust the scheduled service mid-visit: tier (visit
// cadence label), price override, staff assignment, duration, notes.
//
// Save → PUT /admin/schedule/:id/update-details (same endpoint the V1
// EditServiceModal uses, so the server side already understands every
// field sent here). Parent refetches the schedule on success so the
// checkout sheet's totals reflect the change.

import { createPortal } from 'react-dom';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { X, ChevronRight, Check } from 'lucide-react';
import { apiErrorMessage } from './seriesMove';
import AutoDispatchLockBox, { autoDispatchLockSeed, isCoveredByAskedTime } from './AutoDispatchLockBox';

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

// Visit-cadence variants the tech can swap to at the door. These map to
// serviceType strings the server already recognises (matches the pattern
// used by estimate-converter + services-dropdown). Keeping the labels
// short and Square-style — the full marketing names live elsewhere.
// "Monthly" is a visit cadence, never a billing term (owner ruling 2026-09-01:
// never bill monthly). Visits stamped by the old "Billed Monthly" label still
// match the monthly pattern; "Bi-Monthly" does not.
const TIER_OPTIONS = [
  { key: 'monthly',    label: 'Monthly',              subtitle: 'Monthly visits',       duration: 30, pattern: /^(?!.*bi[-\s]?monthly).*monthly/i },
  { key: 'bimonthly',  label: 'Bi-Monthly',           subtitle: 'Every 2 months',       duration: 30, pattern: /bi[-\s]?monthly/i },
  { key: 'quarterly',  label: 'Quarterly',            subtitle: '4 visits per year',    duration: 30, pattern: /quarterly/i },
  { key: 'semiannual', label: 'Semiannual',           subtitle: '2 visits per year',    duration: 45, pattern: /semi[-\s]?annual/i },
  { key: 'one_time',   label: 'One-Time Service',     subtitle: 'Single visit',         duration: 60, pattern: /(one[-\s]?time|single|initial)/i },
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

function initialServiceNotes(service) {
  if (!service || service.notesRedacted) return undefined;
  return Object.prototype.hasOwnProperty.call(service, 'notes') ? (service.notes ?? '') : undefined;
}

function makeInitialEditSnapshot(service, tier, autoDispatchLocked) {
  return {
    tier,
    price: service?.estimatedPrice != null ? String(service.estimatedPrice) : '',
    technicianId: service?.technicianId || '',
    duration: service?.estimatedDuration || 30,
    notes: initialServiceNotes(service),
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

function confirmDiscardEdit(dirty) {
  if (!dirty) return true;
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
  return window.confirm('Discard unsaved service changes?');
}

// Edit appointment's two price/service scopes, posted as priceServiceScope.
const PRICE_SCOPE_OPTIONS = [
  { key: 'this_only', label: 'This appointment only' },
  { key: 'following', label: 'This and following appointments' },
];

export default function MobileServiceEditModal({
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
  const [notes, setNotes] = useState(() => initialServiceNotes(service));
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState(null);
  const [sharedStopAsk, setSharedStopAsk] = useState(false);
  const [showStaffPicker, setShowStaffPicker] = useState(false);
  // Auto-dispatch lock: recurring occurrences only. Sent with the save as the
  // box's value and the value it opened with; the server acts only on a flip.
  const autoDispatchLockedSeed = autoDispatchLockSeed(service);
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
  const priceScopeLabelId = useId();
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

  // If tier changes, surface an updated default duration unless the tech
  // has already hand-edited it. Keep price untouched — we don't know the
  // customer-specific price for a different cadence without a lookup.
  useEffect(() => {
    const opt = TIER_OPTIONS.find((o) => o.key === tier);
    if (opt) setDuration((prev) => prev ?? opt.duration);
  }, [tier]);

  const selectedTech = technicians.find((t) => String(t.id) === String(technicianId));
  const selectedTechLabel = selectedTech
    ? selectedTech.name || selectedTech.fullName || `Tech #${selectedTech.id}`
    : technicianId
    ? `Tech #${technicianId}`
    : 'Unassigned';

  const initialSnapshot = useRef(makeInitialEditSnapshot(service, initialTier.current, autoDispatchLockedSeed));

  const requestClose = () => {
    if (savingRef.current) return;
    const dirty = isServiceEditDirty(initialSnapshot.current, {
      tier, price, technicianId, duration, notes, autoDispatchLocked,
    });
    if (confirmDiscardEdit(dirty)) onClose?.();
  };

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
          autoDispatchLocked,
          autoDispatchLockedWas: autoDispatchLockedSeed,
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

  if (!service) return null;

  return createPortal(
    <div className={`fixed inset-0 z-[115] bg-white overflow-y-auto overscroll-contain ${desktopVisible ? '' : 'md:hidden'}`}>
      {/* Header: X + title + Save */}
      <div
        className="box-border sticky top-0 z-[1] shrink-0 bg-white border-b border-hairline border-zinc-200 flex items-center"
        style={{ height: 'calc(56px + env(safe-area-inset-top, 0px))', paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <button
          type="button"
          onClick={requestClose}
          disabled={saving}
          aria-label="Close"
          className="flex items-center justify-center h-11 w-11 u-focus-ring text-zinc-900 disabled:opacity-50"
        >
          <X size={22} strokeWidth={1.75} />
        </button>
        <div
          className="flex-1 text-center font-medium text-zinc-900 truncate px-2"
          style={{ fontSize: 16 }}
        >
          {headerTitle}
        </div>
        <button
          type="button"
          onClick={() => handleSave()}
          disabled={saving}
          className="bg-zinc-900 text-white font-medium u-focus-ring"
          style={{
            height: 56,
            padding: '0 18px',
            fontSize: 15,
            opacity: saving ? 0.6 : 1,
          }}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>

      <div className="mx-auto" style={{ maxWidth: 560 }}>
        {/* Tier list */}
        <div
          className="uppercase tracking-label font-medium text-ink-tertiary"
          style={{ fontSize: 11, padding: '18px 16px 10px' }}
        >
          {baseName.toUpperCase()}: CHOOSE ONE
        </div>
        <div className="text-ink-secondary" style={{ fontSize: 14, padding: '0 16px 10px' }}>
          Changes the visit name only. Use Edit appointment to change how often visits repeat.
        </div>
        <div>
          {TIER_OPTIONS.map((opt) => {
            const selected = tier === opt.key;
            const priceLabel = selected && price !== '' && !isNaN(parseFloat(price))
              ? `$${parseFloat(price).toFixed(2)}`
              : 'Variable';
            return (
              <button
                key={opt.key}
                type="button"
                onClick={() => setTier(opt.key)}
                className="w-full flex items-center gap-3 bg-white border-b border-hairline border-zinc-200 active:bg-zinc-50 text-left u-focus-ring"
                style={{ padding: '14px 16px' }}
              >
                <div className="flex-1 min-w-0">
                  <div
                    className="font-medium text-zinc-900 truncate"
                    style={{ fontSize: 15 }}
                  >
                    {opt.label}
                  </div>
                  <div
                    className="text-ink-tertiary u-nums"
                    style={{ fontSize: 12, marginTop: 2 }}
                  >
                    {opt.duration} min · {opt.subtitle}
                  </div>
                </div>
                <div
                  className="u-nums text-ink-secondary shrink-0"
                  style={{ fontSize: 14 }}
                >
                  {priceLabel}
                </div>
                <span
                  aria-hidden
                  className="shrink-0 flex items-center justify-center rounded-full"
                  style={{
                    width: 22,
                    height: 22,
                    background: selected ? '#18181B' : 'transparent',
                    border: selected ? 'none' : '1.5px solid #D4D4D8',
                  }}
                >
                  {selected && <Check size={14} className="text-white" strokeWidth={3} />}
                </span>
              </button>
            );
          })}
        </div>

        {/* Price override */}
        <div
          className="bg-white border-b border-hairline border-zinc-200 flex items-center gap-3"
          style={{ padding: '14px 16px', marginTop: 18 }}
        >
          <div
            className="flex-1 text-zinc-900 font-medium"
            style={{ fontSize: 15 }}
          >
            Price
          </div>
          <div className="relative">
            <span
              className="absolute text-ink-tertiary"
              style={{ left: 10, top: '50%', transform: 'translateY(-50%)', fontSize: 14 }}
            >
              $
            </span>
            <input
              type="text"
              inputMode="decimal"
              value={price}
              onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ''))}
              placeholder="0.00"
              className="u-nums text-right border-hairline border-zinc-200 rounded-xs u-focus-ring"
              style={{
                width: 120,
                padding: '8px 10px 8px 22px',
                fontSize: 16,
                background: 'var(--surface-primary, #FFFFFF)',
              }}
            />
          </div>
        </div>

        {/* Price scope — series visits only, once the price changed */}
        {priceScopeActive && (
          <div>
            <div
              id={priceScopeLabelId}
              className="uppercase tracking-label font-medium text-ink-tertiary"
              style={{ fontSize: 11, padding: '18px 16px 10px' }}
            >
              Apply price change to
            </div>
            <div role="radiogroup" aria-labelledby={priceScopeLabelId}>
              {PRICE_SCOPE_OPTIONS.map((opt) => {
                const selected = priceScope === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setPriceScope(opt.key)}
                    className="w-full flex items-center gap-3 bg-white border-b border-hairline border-zinc-200 active:bg-zinc-50 text-left u-focus-ring"
                    style={{ padding: '14px 16px' }}
                  >
                    <div className="flex-1 min-w-0">
                      <div
                        className="font-medium text-zinc-900 truncate"
                        style={{ fontSize: 15 }}
                      >
                        {opt.label}
                      </div>
                    </div>
                    <span
                      aria-hidden
                      className="shrink-0 flex items-center justify-center rounded-full"
                      style={{
                        width: 22,
                        height: 22,
                        background: selected ? '#18181B' : 'transparent',
                        border: selected ? 'none' : '1.5px solid #D4D4D8',
                      }}
                    >
                      {selected && <Check size={14} className="text-white" strokeWidth={3} />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Staff */}
        <button
          type="button"
          onClick={() => setShowStaffPicker((v) => !v)}
          className="w-full bg-white border-b border-hairline border-zinc-200 flex items-center gap-3 text-left active:bg-zinc-50 u-focus-ring"
          style={{ padding: '14px 16px', ...(priceScopeActive ? { marginTop: 18 } : null) }}
        >
          <span
            aria-hidden
            style={{
              width: 3,
              alignSelf: 'stretch',
              background: '#2563EB',
              borderRadius: 2,
            }}
          />
          <div
            className="flex-1 text-zinc-900 font-medium"
            style={{ fontSize: 15 }}
          >
            Staff
          </div>
          <div
            className="u-nums text-ink-secondary truncate"
            style={{ fontSize: 14, maxWidth: 180 }}
          >
            {selectedTechLabel}
          </div>
          <ChevronRight size={16} className="text-ink-tertiary shrink-0" />
        </button>
        {showStaffPicker && (
          <div className="bg-white border-b border-hairline border-zinc-200">
            <button
              type="button"
              onClick={() => { setTechnicianId(''); setShowStaffPicker(false); }}
              className={
                'w-full flex items-center justify-between text-left active:bg-zinc-100 ' +
                (!technicianId ? 'text-zinc-900 font-medium' : 'text-ink-secondary')
              }
              style={{ padding: '12px 16px', fontSize: 14 }}
            >
              <span>Unassigned</span>
              {!technicianId && <Check size={16} className="text-zinc-900" strokeWidth={2.5} />}
            </button>
            {technicians.map((t) => {
              const active = String(t.id) === String(technicianId);
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => { setTechnicianId(t.id); setShowStaffPicker(false); }}
                  className={
                    'w-full flex items-center justify-between text-left active:bg-zinc-100 border-t border-hairline border-zinc-200/60 ' +
                    (active ? 'text-zinc-900 font-medium' : 'text-ink-secondary')
                  }
                  style={{ padding: '12px 16px', fontSize: 14 }}
                >
                  <span>{t.name || t.fullName || `Tech #${t.id}`}</span>
                  {active && <Check size={16} className="text-zinc-900" strokeWidth={2.5} />}
                </button>
              );
            })}
          </div>
        )}

        {/* Duration */}
        <div
          className="bg-white border-b border-hairline border-zinc-200 flex items-center gap-3"
          style={{ padding: '14px 16px' }}
        >
          <div
            className="flex-1 text-zinc-900 font-medium"
            style={{ fontSize: 15 }}
          >
            Duration
          </div>
          <input
            type="number"
            inputMode="numeric"
            min="0"
            step="5"
            value={duration}
            onChange={(e) => setDuration(e.target.value)}
            className="u-nums text-right border-hairline border-zinc-200 rounded-xs u-focus-ring"
            style={{
              width: 80,
              padding: '8px 10px',
              fontSize: 16,
              background: 'var(--surface-primary, #FFFFFF)',
            }}
          />
          <span
            className="text-ink-tertiary"
            style={{ fontSize: 13 }}
          >
            mins
          </span>
        </div>

        <AutoDispatchLockBox
          service={service}
          checked={autoDispatchLocked}
          onChange={setAutoDispatchLocked}
          disabled={saving}
          boxSize={22}
          helperColor="#71717A"
          coveredByAskedTime={isCoveredByAskedTime(service, { hasWindowStart: Boolean(service.windowStart) })}
          rowProps={{ className: 'bg-white border-b border-hairline border-zinc-200 text-zinc-900', style: { padding: '14px 16px' } }}
        />

        {/* Notes */}
        <div
          className="bg-white"
          style={{ padding: '16px' }}
        >
          <div
            className="uppercase tracking-label font-medium text-ink-tertiary"
            style={{ fontSize: 11, marginBottom: 6 }}
          >
            Notes
          </div>
          <textarea
            value={notes ?? (service?.notes || '')}
            onChange={(e) => { if (!service?.notesRedacted) setNotes(e.target.value); }}
            readOnly={Boolean(service?.notesRedacted)}
            disabled={saving || Boolean(service?.notesRedacted)}
            placeholder="Add Note"
            rows={3}
            className="w-full text-zinc-900 u-focus-ring"
            style={{
              fontSize: 14,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              resize: 'vertical',
              minHeight: 60,
              padding: 0,
            }}
          />
          {service?.notesRedacted && (
            <div className="text-ink-tertiary" style={{ fontSize: 12, marginTop: 4 }}>
              Access codes in this note are hidden outside the visit window.
            </div>
          )}
        </div>

        {sharedStopAsk && (
          <div role="group" aria-label="This stop has more than one service" style={{ padding: '12px 16px', fontSize: 14 }} className="text-zinc-900">
            <div className="font-medium">This stop has more than one service. Nothing was changed.</div>
            <div className="flex gap-2" style={{ marginTop: 10 }}>
              <button type="button" disabled={saving} onClick={() => handleSave('together')} className="bg-zinc-900 text-white font-medium u-focus-ring" style={{ minHeight: 44, padding: '0 14px', fontSize: 14, borderRadius: 6 }}>
                Change the whole stop
              </button>
              <button type="button" disabled={saving} onClick={() => handleSave('separate')} className="bg-white text-zinc-900 font-medium u-focus-ring border border-zinc-300" style={{ minHeight: 44, padding: '0 14px', fontSize: 14, borderRadius: 6 }}>
                Separate this service
              </button>
            </div>
          </div>
        )}
        {error && (
          <div
            className="text-alert-fg"
            style={{ padding: '12px 16px', fontSize: 13 }}
          >
            {error}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
