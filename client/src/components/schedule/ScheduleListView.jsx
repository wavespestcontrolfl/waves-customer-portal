// admin-ui-standard: v1
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { ClipboardList } from 'lucide-react';
import { Badge, Button, SearchInput, cn, useConfirmDialog } from '../ui';
import MobileListFilters from '../admin/MobileListFilters';
import useIsMobile from '../../hooks/useIsMobile';
import { addETDays, etDateString } from '../../lib/timezone';
import { useBulkSlotConflicts } from './useSlotConflicts';
import { fetchSeriesMovePreview, isCollectivePreview } from './seriesMove';
import { getAdminUser } from '../../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...options.headers,
    },
    ...options,
  }).then(r => { if (!r.ok) throw new Error(`${r.status}`); return r.json(); });
}

function fmtDate(d) {
  if (!d) return '';
  const [y, m, day] = String(d).split('T')[0].split('-');
  return `${Number(m)}/${Number(day)}`;
}

function fmtTime(hhmm) {
  if (!hhmm) return '';
  const [h, m] = hhmm.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const hr = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return m === 0 ? `${hr} ${ampm}` : `${hr}:${String(m).padStart(2, '0')} ${ampm}`;
}

const STATUS_LABELS = {
  pending: 'Pending', confirmed: 'Confirmed', en_route: 'En Route',
  on_site: 'On Site', completed: 'Completed', skipped: 'Skipped', cancelled: 'Cancelled',
};

const isPrepaid = (s) => Number(s.prepaidAmount ?? s.checkoutPrepaidCredit) > 0;

function StatusBadge({ status }) {
  const closed = status === 'cancelled' || status === 'skipped';
  return <Badge tone={status === 'completed' ? 'neutral' : closed ? 'alert' : 'strong'}>{STATUS_LABELS[status] || status}</Badge>;
}

function useBulkCancellation({ selected, selectedMetaRef, fetchSeqRef, bulkAction, bulkNotify, bulkWaiveCardHoldFee }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  // Bulk cancel writes one row per selected id — the bulk-action route
  // has no scope, so a selected visit of a recurring plan is cancelled
  // alone and its plan keeps generating visits. Say so in the bar while
  // Cancel is chosen, and once more on Apply. Ending a plan stays with the
  // scoped cancel (appointment sidebar / Edit appointment modal). Computed
  // per render (not memoised on `selected`) so a meta refresh after an
  // edit is picked up. Any refresh while the dialog is open requires a new decision.
  const inPlanSelectedCount = Array.from(selected).filter((id) => selectedMetaRef.current.get(id)?.inPlan).length;
  const bulkCancelPlanNotice = bulkAction === 'cancel' && inPlanSelectedCount > 0
    ? `Selected visits that belong to a recurring plan: ${inPlanSelectedCount}. Only those visits are cancelled and each plan continues. To end a plan, cancel it from the appointment sidebar or the Edit appointment modal.`
    : '';

  const confirmCancellation = async () => {
    const version = fetchSeqRef.current;
    const visits = selected.size === 1 ? 'visit' : 'visits';
    const question = [
      bulkCancelPlanNotice,
      bulkNotify === 'text' ? 'Text each customer.' : 'Do not text customers.',
      bulkWaiveCardHoldFee ? 'Waive card-hold late-cancel fees.' : 'Late-cancel fees may apply.',
      `Cancel ${selected.size} selected ${visits}?`,
    ].filter(Boolean).join('\n\n');
    if (!(await confirm(question, { confirmLabel: 'Confirm cancellation' }))) return false;
    if (version === fetchSeqRef.current) return true;
    showScheduleSaveNotice('The list refreshed. Review your selection and try again. No visits were cancelled.');
    return false;
  };

  return { bulkCancelPlanNotice, confirmCancellation, confirmDialog };
}

function ListCustomer({ service, onViewCustomer, onEdit }) {
  const name = service.customerName || 'Unassigned';
  const linked = onViewCustomer && service.customerId;
  const appointment = `Open appointment: ${name}, ${fmtDate(service.scheduledDate)}`;
  return (
    <div className="flex items-center gap-2">
      {linked && (
        <button
          type="button"
          className="min-w-0 text-left font-medium text-[color:var(--waves-ocean)] underline underline-offset-2 [overflow-wrap:anywhere] u-focus-ring"
          aria-label={`Open Customer 360 for ${name}`}
          onClick={(event) => { event.stopPropagation(); onViewCustomer(service); }}
        >
          {name}
        </button>
      )}
      <button
        type="button"
        className={cn('rounded-sm u-focus-ring text-left font-medium', linked && 'shrink-0 p-2 text-[color:var(--waves-ocean)] hover:bg-surface-hover')}
        aria-label={appointment}
        title={appointment}
        onClick={(event) => { event.stopPropagation(); onEdit?.(service); }}
      >
        {linked ? <ClipboardList size={18} aria-hidden="true" /> : name}
      </button>
      {service.tier && <Badge tone="neutral">{service.tier}</Badge>}
    </div>
  );
}

function ListFilterFields({ filters, setFilter, technicians }) {
  return (
    <>
      <label className="flex flex-col gap-0.5">
        <span className="text-14 text-zinc-500 font-medium">From</span>
        <input type="date" value={filters.from} onChange={e => setFilter('from', e.target.value)}
          className="min-h-11 text-16 u-nums px-2 py-1.5 border-hairline border-zinc-300 rounded-sm" />
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="text-14 text-zinc-500 font-medium">To</span>
        <input type="date" value={filters.to} onChange={e => setFilter('to', e.target.value)}
          className="min-h-11 text-16 u-nums px-2 py-1.5 border-hairline border-zinc-300 rounded-sm" />
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="text-14 text-zinc-500 font-medium">Status</span>
        <select value={filters.status} onChange={e => setFilter('status', e.target.value)}
          className="min-h-11 text-16 px-2 py-1.5 border-hairline border-zinc-300 rounded-sm">
          <option value="">All</option>
          <option value="pending">Pending</option>
          <option value="confirmed">Confirmed</option>
          <option value="en_route">En Route</option>
          <option value="on_site">On Site</option>
          <option value="completed">Completed</option>
          <option value="skipped">Skipped</option>
        </select>
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="text-14 text-zinc-500 font-medium">Tech</span>
        <select value={filters.techId} onChange={e => setFilter('techId', e.target.value)}
          className="min-h-11 text-16 px-2 py-1.5 border-hairline border-zinc-300 rounded-sm">
          <option value="">All</option>
          <option value="unassigned">Unassigned</option>
          {technicians.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="text-14 text-zinc-500 font-medium">Prepaid</span>
        <select value={filters.prepaid} onChange={e => setFilter('prepaid', e.target.value)}
          className="min-h-11 text-16 px-2 py-1.5 border-hairline border-zinc-300 rounded-sm">
          <option value="">All</option>
          <option value="true">Prepaid</option>
          <option value="false">Not prepaid</option>
        </select>
      </label>
    </>
  );
}

const PHONE_SORTS = [
  ['scheduledDate:asc', 'Date, earliest first'], ['scheduledDate:desc', 'Date, latest first'],
  ['customerName:asc', 'Customer, A to Z'], ['customerName:desc', 'Customer, Z to A'],
  ['serviceType:asc', 'Service, A to Z'], ['serviceType:desc', 'Service, Z to A'],
  ['technicianName:asc', 'Tech, A to Z'], ['technicianName:desc', 'Tech, Z to A'],
  ['status:asc', 'Status, A to Z'], ['status:desc', 'Status, Z to A'],
  ['estimatedPrice:asc', 'Price, low to high'], ['estimatedPrice:desc', 'Price, high to low'],
];

function PhoneListControls({ filters, setFilter, technicians, activeCount, onClear, sort, onSort }) {
  return (
    <MobileListFilters searchLabel="Search" search={filters.search} onSearchChange={(value) => setFilter('search', value)}
      activeFilterCount={activeCount} onClearFilters={onClear}>
      <ListFilterFields filters={filters} setFilter={setFilter} technicians={technicians} />
      <label className="flex flex-col gap-0.5">
        <span className="text-14 text-zinc-500 font-medium">Sort this page</span>
        <select value={sort} onChange={(e) => onSort(...e.target.value.split(':'))}
          className="min-h-11 text-16 px-2 py-1.5 border-hairline border-zinc-300 rounded-sm">
          {PHONE_SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </MobileListFilters>
  );
}

function BulkActionFields({
  technicians, bulkAction, bulkTechId, setBulkTechId, bulkDate, setBulkDate, bulkNotify, setBulkNotify,
  bulkWaiveCardHoldFee, setBulkWaiveCardHoldFee, bulkPrepaidAmount, setBulkPrepaidAmount, bulkPrepaidMethod, setBulkPrepaidMethod,
}) {
  return (
    <>
      {bulkAction === 'reassign' && (
        <select value={bulkTechId} onChange={e => setBulkTechId(e.target.value)}
          className="min-h-11 text-16 px-2 py-1 rounded-sm bg-zinc-800 text-white border border-zinc-600">
          <option value="">Unassign</option>
          {technicians.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      )}
      {bulkAction === 'reschedule' && (
        <input type="date" value={bulkDate} onChange={e => setBulkDate(e.target.value)}
          className="min-h-11 text-16 u-nums px-2 py-1 rounded-sm bg-zinc-800 text-white border border-zinc-600" />
      )}
      {(bulkAction === 'reschedule' || bulkAction === 'cancel') && (
        <select value={bulkNotify} onChange={e => setBulkNotify(e.target.value)}
          className="min-h-11 text-16 px-2 py-1 rounded-sm bg-zinc-800 text-white border border-zinc-600">
          <option value="text">Text each customer</option>
          <option value="none">Don&rsquo;t send notifications</option>
        </select>
      )}
      {bulkAction === 'cancel' && (
        <label className="flex min-h-11 items-center gap-1.5 text-14 text-zinc-300 select-none cursor-pointer">
          <input
            type="checkbox"
            checked={bulkWaiveCardHoldFee}
            onChange={e => setBulkWaiveCardHoldFee(e.target.checked)}
            className="accent-white"
          />
          Waive card-hold late-cancel fees (Waves-initiated)
        </label>
      )}
      {bulkAction === 'mark_prepaid' && (
        <>
          <input type="number" value={bulkPrepaidAmount} onChange={e => setBulkPrepaidAmount(e.target.value)}
            placeholder="$" min="0" step="0.01"
            className="min-h-11 text-16 u-nums px-2 py-1 rounded-sm bg-zinc-800 text-white border border-zinc-600 w-20" />
          <select value={bulkPrepaidMethod} onChange={e => setBulkPrepaidMethod(e.target.value)}
            className="min-h-11 text-16 px-2 py-1 rounded-sm bg-zinc-800 text-white border border-zinc-600">
            <option value="cash">Cash</option>
            <option value="zelle">Zelle</option>
            <option value="venmo">Venmo</option>
            <option value="paypal">PayPal</option>
            <option value="check">Check</option>
            <option value="card_over_phone">Card</option>
          </select>
        </>
      )}
    </>
  );
}

function BulkNotices({ bulkAction, bulkDate, bulkConflicts, bulkCancelPlanNotice }) {
  return (
    <>
      {bulkAction === 'reschedule' && (bulkConflicts.conflictCount > 0 || bulkConflicts.truncated) && (
        <span className="basis-full text-14 font-medium">
          {bulkConflicts.conflictCount > 0
            ? `⚠️ ${bulkConflicts.conflictCount} of the selected visits overlap existing appointments on ${bulkDate}.`
            : '⚠️ Overlap check covered only the first 25 selected visits.'}
          {bulkConflicts.conflictCount > 0 && bulkConflicts.truncated ? ' (checked first 25)' : ''}
        </span>
      )}
      {bulkCancelPlanNotice && (
        <span className="basis-full text-14 font-medium">
          ⚠️ {bulkCancelPlanNotice}
        </span>
      )}
    </>
  );
}

// Stays in view while a phone's cards scroll under it.
function BulkBar({ count, busy, listReady, onApply, onClear, fields, notices }) {
  const { bulkAction, setBulkAction, setBulkWaiveCardHoldFee, setBulkNotify, bulkDate, bulkPrepaidAmount } = fields;
  const missingValue = (bulkAction === 'reschedule' && !bulkDate) || (bulkAction === 'mark_prepaid' && !bulkPrepaidAmount);
  return (
    <div role="group" aria-label="Bulk actions"
      className="sticky -top-4 z-10 flex flex-wrap items-center gap-2 px-3 py-2 bg-zinc-900 text-white rounded-sm text-14 md:static">
      <span className="u-nums font-medium">{count} selected</span>
      <span className="text-zinc-500">·</span>
      <select value={bulkAction}
        onChange={e => { setBulkAction(e.target.value); setBulkWaiveCardHoldFee(false); setBulkNotify(e.target.value === 'cancel' ? 'text' : 'none'); }}
        className="min-h-11 text-16 px-2 py-1 rounded-sm bg-zinc-800 text-white border border-zinc-600">
        <option value="">Choose action…</option>
        <option value="reassign">Reassign tech</option>
        <option value="reschedule">Reschedule</option>
        <option value="cancel">Cancel</option>
        <option value="mark_prepaid">Mark prepaid</option>
      </select>
      <BulkActionFields {...fields} />
      {bulkAction && (
        <Button density="comfortable" variant="primary" className="min-h-11" onClick={onApply} disabled={busy || !listReady || missingValue}>
          {busy ? 'Applying…' : 'Apply'}
        </Button>
      )}
      <div className="flex-1" />
      <button type="button" onClick={onClear} className="min-h-11 px-2 text-14 text-white">Clear</button>
      <BulkNotices {...notices} />
    </div>
  );
}

function PhoneVisitCard({ service: s, selected, onToggle, onEdit, onViewCustomer }) {
  const time = [s.windowStart, s.windowEnd].filter(Boolean).map(fmtTime).join('–');
  const when = [fmtDate(s.scheduledDate), time].filter(Boolean).join(' · ');
  return (
    <li className={cn('flex gap-1 rounded-md border-hairline border-solid border-zinc-200 bg-white p-2', selected && 'bg-zinc-50')}>
      {onToggle && (
        <label className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center">
          <input type="checkbox" checked={selected} onChange={() => onToggle(s.id)}
            aria-label={`Select ${s.customerName || 'Unassigned'}, ${when}`} className="h-5 w-5 accent-[color:var(--waves-ocean)]" />
        </label>
      )}
      <div className="min-w-0 flex-1 cursor-pointer px-1 [&_button]:min-h-11 [&_button]:min-w-11" onClick={() => onEdit?.(s)}>
        <ListCustomer service={s} onViewCustomer={onViewCustomer} onEdit={onEdit} />
        <div className="text-14 text-zinc-900">{s.serviceType}</div>
        <div className="text-14 u-nums text-zinc-500">{when} · {s.technicianName || 'No tech'}</div>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <StatusBadge status={s.status} />
          {isPrepaid(s) && <Badge tone="neutral">Prepaid</Badge>}
          {s.estimatedPrice != null && <span className="ml-auto text-14 font-medium u-nums text-zinc-900">${s.estimatedPrice.toFixed(2)}</span>}
        </div>
      </div>
    </li>
  );
}

function PhoneVisitCards({ status, onRetry, rows, selected, onToggle, all, onEdit, onViewCustomer }) {
  if (status.loading) return <p className="py-8 text-center text-14 text-zinc-500">Loading…</p>;
  if (status.loadError) return (
    <div className="py-8 text-center text-14">
      <div role="alert" className="mb-3 text-alert-fg">Failed to load appointments</div>
      <Button density="comfortable" onClick={onRetry}>Retry</Button>
    </div>
  );
  return (
    <>
      <div className="flex min-h-11 items-center justify-between gap-2 text-14 text-zinc-500">
        {onToggle && rows.length > 0 && (
          <label className="flex min-h-11 cursor-pointer items-center gap-3 pl-5 text-zinc-900">
            <input type="checkbox" checked={all.checked} onChange={all.onToggle} className="h-5 w-5 accent-[color:var(--waves-ocean)]"
              ref={node => { if (node) node.indeterminate = all.some && !all.checked; }} />
            Select all on this page
          </label>
        )}
        <span className="ml-auto u-nums">{status.total} results</span>
      </div>
      {rows.length === 0 && <p className="py-8 text-center text-14 text-zinc-500">No appointments match your filters</p>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Appointments">
        {rows.map((s) => (
          <PhoneVisitCard key={s.id} service={s} selected={selected.has(s.id)} onToggle={onToggle} onEdit={onEdit} onViewCustomer={onViewCustomer} />
        ))}
      </ul>
    </>
  );
}

export default function ScheduleListView({ technicians = [], onEdit, onViewCustomer, onRefresh, refreshKey = 0, lastSave = null }) {
  // The selection checkboxes and the bulk bar post /admin/schedule/bulk-action,
  // which is office-only: a technician gets the plain list.
  const canBulk = getAdminUser()?.role === 'admin';
  const colCount = canBulk ? 9 : 8;
  const [services, setServices] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selected, setSelected] = useState(new Set());
  // Scheduling metadata for every selected id, captured at selection time —
  // the selection survives pagination/filter changes while `services` only
  // holds the current page, and Apply submits EVERY selected id, so the
  // bulk conflict check must cover rows no longer loaded. Entries follow
  // the selection: deleted on deselect, cleared when it empties.
  const selectedMetaRef = useRef(new Map());
  const rememberSelectedMeta = useCallback((s) => {
    selectedMetaRef.current.set(s.id, {
      id: s.id,
      windowStart: s.windowStart,
      windowEnd: s.windowEnd,
      durationMinutes: s.estimatedDuration,
      // The bulk reschedule pre-flight below needs these for rows selected
      // on other pages.
      scheduledDate: s.scheduledDate ? String(s.scheduledDate).split('T')[0] : '',
      isRecurring: !!(s.isRecurring ?? s.is_recurring),
      // Plan membership for the bulk-cancel notice: boosters are stored
      // is_recurring=false but carry recurring_parent_id, and legacy series
      // rows carry only recurring_pattern (the shape #3857 handles in the
      // mobile sheet); cancelling either alone leaves its plan running just
      // the same (Codex #3868 r1 + r4).
      inPlan: !!(s.isRecurring ?? s.is_recurring) || !!(s.recurringParentId ?? s.recurring_parent_id) || !!(s.recurringPattern ?? s.recurring_pattern),
    });
  }, []);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [sortCol, setSortCol] = useState('scheduledDate');
  const [sortDir, setSortDir] = useState('asc');

  const isMobile = useIsMobile();
  const defaultFilters = useMemo(() => ({
    from: etDateString(), to: etDateString(addETDays(new Date(), 30)), status: '', techId: '', prepaid: '', search: '',
  }), []);
  const [filters, setFilters] = useState(defaultFilters);
  const setFilter = (key, value) => { setFilters((prev) => ({ ...prev, [key]: value })); setPage(1); };
  const [bulkAction, setBulkAction] = useState('');
  const [bulkTechId, setBulkTechId] = useState('');
  const [bulkDate, setBulkDate] = useState('');
  const [bulkPrepaidAmount, setBulkPrepaidAmount] = useState('');
  const [bulkPrepaidMethod, setBulkPrepaidMethod] = useState('cash');
  // Business-initiated bulk cancels can waive the one-time card-hold
  // late-cancel fee. Default OFF: unchecked keeps today's behavior (an
  // in-window cancel of a held-card visit charges the disclosed fee).
  const [bulkWaiveCardHoldFee, setBulkWaiveCardHoldFee] = useState(false);
  // Whether the batch texts each customer. Seeded per action when it's
  // picked: reschedule defaults silent (matching the drag-and-drop modal),
  // cancel defaults to texting (matching the appointment sidebar).
  const [bulkNotify, setBulkNotify] = useState('none');

  // Only the newest request commits rows, meta and loading: a slower
  // filter/page response landing after the save-driven refresh must not
  // restore pre-edit meta (pre-push hook P1).
  const fetchSeqRef = useRef(0);
  const pendingSaveRef = useRef(null);
  const fetchList = useCallback(async (editedId = null) => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setLoadError(false);
    const params = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => { if (value) params.set(key, value); });
    params.set('page', page);
    params.set('limit', 50);
    // Failed rows remain unverifiable for saved-row selection cleanup,
    // but the rendered error must stay distinct from successful zero matches.
    const data = await adminFetch(`/admin/schedule/list?${params}`).catch(() => null);
    if (seq !== fetchSeqRef.current) return;
    setLoadError(data === null);
    const rows = data?.services || [];
    setServices(rows);
    setTotal(data?.total || 0);
    // A selected row edited meanwhile (e.g. made recurring in the Edit
    // modal) comes back changed — refresh its meta from the fresh page
    // so the bulk pre-flights read the saved row (Codex #3868 r2 P2).
    rows.forEach((s) => { if (selectedMetaRef.current.has(s.id)) rememberSelectedMeta(s); });
    // The row the host just saved may have left the filtered page
    // (date/status/tech/service changed) or the refresh may have failed.
    // Its cached meta is then unverifiable, so drop it from the selection
    // rather than bulk-act on a pre-edit snapshot (Codex #3868 r3 P2).
    // Other-page selections are untouched: only the saved id is checked.
    if (editedId) {
      pendingSaveRef.current = null;
      if (selectedMetaRef.current.has(editedId) && !rows.some((s) => s.id === editedId)) {
        selectedMetaRef.current.delete(editedId);
        setSelected((prev) => { const next = new Set(prev); next.delete(editedId); return next; });
      }
    }
    setLoading(false);
  }, [filters, page, rememberSelectedMeta]);

  // refreshKey: the host bumps it after any mutation (edit, create,
  // completion, payment…) so the list re-reads rows it did not itself
  // change. lastSave: the host names the visit its Edit / prepay modal
  // just saved (a fresh object per save, so a nested Mark prepaid save
  // followed by the real edit counts twice); only that row is re-verified
  // against the fresh page — a generic bump or a dismissed modal never
  // drops a selection (Codex r3/r5 + pre-push hook P1s).
  // The saved id stays pending until a request carrying it commits: a
  // filter/page fetch started during the save-driven refresh supersedes
  // it (fetchSeqRef) and must verify the row instead (Codex r6).
  const seenSaveRef = useRef(lastSave);
  useEffect(() => {
    if (lastSave && lastSave !== seenSaveRef.current) pendingSaveRef.current = lastSave.id;
    seenSaveRef.current = lastSave;
    fetchList(pendingSaveRef.current);
  }, [fetchList, refreshKey, lastSave]);

  const sorted = useMemo(() => {
    const arr = [...services];
    arr.sort((a, b) => {
      let va = a[sortCol], vb = b[sortCol];
      if (va == null) va = '';
      if (vb == null) vb = '';
      if (typeof va === 'string') va = va.toLowerCase();
      if (typeof vb === 'string') vb = vb.toLowerCase();
      if (va < vb) return sortDir === 'asc' ? -1 : 1;
      if (va > vb) return sortDir === 'asc' ? 1 : -1;
      return 0;
    });
    return arr;
  }, [services, sortCol, sortDir]);

  const toggleSort = (col) => {
    if (sortCol === col) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortCol(col); setSortDir('asc'); }
  };

  const toggleSelect = (id) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
        selectedMetaRef.current.delete(id);
      } else {
        next.add(id);
        const row = services.find((s) => s.id === id);
        if (row) rememberSelectedMeta(row);
      }
      return next;
    });
  };

  const allVisibleSelected = sorted.length > 0 && sorted.every(s => selected.has(s.id));
  const someVisibleSelected = sorted.some(s => selected.has(s.id));

  const toggleAll = () => {
    if (allVisibleSelected) setSelected(new Set());
    else {
      selectedMetaRef.current.clear();
      sorted.forEach(rememberSelectedMeta);
      setSelected(new Set(sorted.map(s => s.id)));
    }
  };

  // A checked waive must never outlive the selection it was decided for:
  // Clear, deselecting the last row, and Apply all empty the selection and
  // drop the flag here (Apply also resets it explicitly on success).
  useEffect(() => {
    if (selected.size === 0) {
      setBulkWaiveCardHoldFee(false);
      selectedMetaRef.current.clear();
    }
  }, [selected]);

  // Advisory overlap summary for a bulk reschedule — each selected visit
  // keeps its own window on the new date, all selected ids excluded so
  // intra-selection overlap isn't noise. Sourced from the captured metadata,
  // not the current page's rows, so selections retained from other pages are
  // still checked. Warn-only: Apply never disables.
  const bulkConflicts = useBulkSlotConflicts({
    date: bulkDate,
    services: Array.from(selected)
      .map((id) => selectedMetaRef.current.get(id))
      .filter(Boolean),
    enabled: bulkAction === 'reschedule' && !!bulkDate,
  });

  const { bulkCancelPlanNotice, confirmCancellation, confirmDialog } = useBulkCancellation({
    selected, selectedMetaRef, fetchSeqRef, bulkAction, bulkNotify, bulkWaiveCardHoldFee,
  });

  const executeBulkAction = async () => {
    if (!bulkAction || selected.size === 0) return;
    if (bulkAction === 'cancel' && !(await confirmCancellation())) return;
    setBulkBusy(true);
    try {
      // Collective series moves (GATE_ADMIN_COLLECTIVE_MOVE): this bulk mover
      // writes one row per visit and cannot shift a recurring plan's later
      // visits — the server refuses those rows (failed[]) while the one-time
      // rows commit. Read each recurring plan first and refuse the WHOLE
      // batch before anything moves, naming where the plan can be moved
      // (GH codex P1). Gate off: previews say collective:false, nothing
      // changes.
      if (bulkAction === 'reschedule') {
        const recurring = Array.from(selected)
          .map((id) => selectedMetaRef.current.get(id))
          .filter((m) => m && m.isRecurring && m.scheduledDate !== bulkDate);
        if (recurring.length > 0) {
          const previews = await Promise.allSettled(recurring.map((m) => fetchSeriesMovePreview(m.id, bulkDate)));
          const unreadable = previews.filter((p) => p.status !== 'fulfilled').length;
          if (unreadable > 0) {
            showScheduleSaveNotice(`Couldn't read the recurring plan for ${unreadable} selected visit${unreadable === 1 ? '' : 's'} — nothing was moved. Try again.`);
            setBulkBusy(false);
            return;
          }
          const collective = previews.filter((p) => isCollectivePreview(p.value)).length;
          if (collective > 0) {
            showScheduleSaveNotice(
              `${collective} selected visit${collective === 1 ? ' is' : 's are'} part of a recurring plan — with collective moves on, each moves with its later visits, which this list can't do. Nothing was moved. Move ${collective === 1 ? 'it' : 'them'} from the Day/Week grid or the Edit appointment modal, then bulk-move the rest.`,
            );
            setBulkBusy(false);
            return;
          }
        }
      }
      let payload = {};
      if (bulkAction === 'reassign') payload = { technicianId: bulkTechId || null };
      else if (bulkAction === 'reschedule') payload = { scheduledDate: bulkDate, notifyCustomer: bulkNotify === 'text' };
      else if (bulkAction === 'cancel') payload = { waiveCardHoldFee: bulkWaiveCardHoldFee, notifyCustomer: bulkNotify === 'text' };
      else if (bulkAction === 'mark_prepaid') payload = { totalAmount: Number(bulkPrepaidAmount), method: bulkPrepaidMethod };

      const res = await adminFetch('/admin/schedule/bulk-action', {
        method: 'POST',
        body: JSON.stringify({ action: bulkAction, serviceIds: Array.from(selected), payload }),
      });
      // The batch itself committed, but some requested texts didn't go out —
      // tell the operator before the selection (and its context) is cleared.
      if (bulkNotify === 'text' && Array.isArray(res?.notificationFailures) && res.notificationFailures.length > 0) {
        const lines = res.notificationFailures.slice(0, 8).map(f => `• ${f.reason}`);
        showScheduleSaveNotice(
          `${bulkAction === 'cancel' ? 'Cancelled' : 'Rescheduled'}, but ${res.notificationFailures.length} customer(s) were not texted:\n${lines.join('\n')}`,
        );
      }
      // Rows the server refused (a recurring plan under the collective gate,
      // a terminal row, …) — say so before the selection is cleared instead
      // of reading the HTTP 200 as a full success.
      if (Array.isArray(res?.failed) && res.failed.length > 0) {
        const lines = res.failed.slice(0, 8).map((f) => `• ${f.reason}`);
        showScheduleSaveNotice(
          `${res.updatedCount ?? 0} updated, ${res.failed.length} not updated:\n${lines.join('\n')}`,
        );
      }
      // Advisory schedule-overlap notes — the moves committed (conflicts no
      // longer block staff saves); say which rows now stack before the
      // selection is cleared.
      if (Array.isArray(res?.overlapWarnings) && res.overlapWarnings.length > 0) {
        showScheduleSaveNotice(
          `Moved. ${res.overlapWarnings.length} visit(s) now overlap another appointment on the schedule — all are kept on the calendar.`,
        );
      }
      // Route-check notes: the arrival-window
      // check's own text per visit, apart from the overlap count above. One
      // line per distinct warning; visits are counted once however many
      // notes they carry. The moves committed either way.
      if (Array.isArray(res?.routeWarnings) && res.routeWarnings.length > 0) {
        const visits = new Set(res.routeWarnings.map((w) => String(w?.id)));
        const texts = [...new Set(res.routeWarnings.map((w) => w?.warning).filter(Boolean))];
        showScheduleSaveNotice(
          `Moved. The route check flagged ${visits.size} visit(s) — all are kept on the calendar:\n${texts.slice(0, 8).map((t) => `• ${t}`).join('\n')}`,
        );
      }
      setSelected(new Set());
      setBulkAction('');
      // One decision per bulk cancel: never let a checked waive leak into
      // the next batch and silently forfeit disclosed fees.
      setBulkWaiveCardHoldFee(false);
      fetchList();
      onRefresh?.();
    } catch (e) {
      showScheduleSaveNotice('Bulk action failed: ' + e.message);
    }
    setBulkBusy(false);
  };

  const thClass = 'text-left text-14 font-medium text-zinc-500 px-3 py-2 border-b border-hairline border-zinc-200 whitespace-nowrap';
  const tdClass = 'px-3 py-2.5 text-14 border-b border-hairline border-zinc-100';

  const SortIndicator = ({ col }) => {
    if (sortCol !== col) return null;
    return <span aria-hidden="true" className="ml-0.5 text-zinc-400">{sortDir === 'asc' ? '↑' : '↓'}</span>;
  };
  // A sortable header is a real button (keyboard reachable) and the <th>
  // announces the sort through aria-sort. A render helper rather than a
  // component defined inside render (that would remount every header).
  const sortTh = (col, label, className) => (
    <th
      className={cn(thClass, className)}
      aria-sort={sortCol === col ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        onClick={() => toggleSort(col)}
        className="inline-flex items-center gap-0.5 font-medium text-inherit hover:text-zinc-900 u-focus-ring"
      >
        {label}<SortIndicator col={col} />
      </button>
    </th>
  );

  return (
    <div className="flex flex-col gap-3">
      {confirmDialog}
      {isMobile ? (
        <PhoneListControls filters={filters} setFilter={setFilter} technicians={technicians}
          activeCount={Object.keys(filters).filter((key) => key !== 'search' && filters[key] !== defaultFilters[key]).length}
          onClear={() => { setFilters((prev) => ({ ...defaultFilters, search: prev.search })); setPage(1); }}
          sort={`${sortCol}:${sortDir}`} onSort={(col, dir) => { setSortCol(col); setSortDir(dir); }} />
      ) : (
        <div className="flex flex-wrap items-end gap-2 px-1">
          <ListFilterFields filters={filters} setFilter={setFilter} technicians={technicians} />
          <div className="w-full md:w-52">
            <SearchInput aria-label="Search" value={filters.search} onChange={e => setFilter('search', e.target.value)} />
          </div>
          <div className="flex-1" />
          {!loading && !loadError && <span className="text-14 text-zinc-500 u-nums self-end pb-1.5">{total} results</span>}
        </div>
      )}

      {/* Bulk actions toolbar */}
      {canBulk && selected.size > 0 && (
        <BulkBar
          count={selected.size} busy={bulkBusy} onApply={executeBulkAction} onClear={() => setSelected(new Set())}
          // A bulk action must not read selection meta while the save-driven
          // refresh is still in flight (Codex #3868 r4).
          listReady={!loading && !loadError}
          fields={{
            technicians, bulkAction, setBulkAction, bulkTechId, setBulkTechId, bulkDate, setBulkDate, bulkNotify, setBulkNotify,
            bulkWaiveCardHoldFee, setBulkWaiveCardHoldFee, bulkPrepaidAmount, setBulkPrepaidAmount, bulkPrepaidMethod, setBulkPrepaidMethod,
          }}
          notices={{ bulkAction, bulkDate, bulkConflicts, bulkCancelPlanNotice }}
        />
      )}

      {isMobile && (
        <PhoneVisitCards
          status={{ loading, loadError, total }} onRetry={() => fetchList(pendingSaveRef.current)}
          rows={sorted} selected={selected} onToggle={canBulk ? toggleSelect : null}
          all={{ checked: allVisibleSelected, some: someVisibleSelected, onToggle: toggleAll }}
          onEdit={onEdit} onViewCustomer={onViewCustomer}
        />
      )}

      {/* Table */}
      {!isMobile && <div className="overflow-x-auto">
        <table className="w-full border-collapse min-w-[700px]">
          <thead>
            <tr>
              {canBulk && (
                <th className={cn(thClass, 'w-8')}>
                  <input type="checkbox" checked={allVisibleSelected}
                    aria-label="Select all visible appointments"
                    ref={node => { if (node) node.indeterminate = someVisibleSelected && !allVisibleSelected; }}
                    disabled={loading || loadError || sorted.length === 0}
                    onChange={toggleAll}
                    className="w-4 h-4" style={{ accentColor: '#18181B' }} />
                </th>
              )}
              {sortTh('customerName', 'Customer')}
              {sortTh('serviceType', 'Service')}
              {sortTh('scheduledDate', 'Date')}
              <th className={thClass}>Time</th>
              {sortTh('technicianName', 'Tech')}
              {sortTh('status', 'Status')}
              <th className={thClass}>Prepaid</th>
              {sortTh('estimatedPrice', 'Price', 'text-right')}
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={colCount} className="px-3 py-8 text-center text-zinc-400 text-14">Loading…</td></tr>
            )}
            {!loading && loadError && (
              <tr><td colSpan={colCount} className="px-3 py-8 text-center text-14">
                <div role="alert" className="text-alert-fg mb-3">Failed to load appointments</div>
                <Button onClick={() => fetchList(pendingSaveRef.current)}>Retry</Button>
              </td></tr>
            )}
            {!loading && !loadError && sorted.length === 0 && (
              <tr><td colSpan={colCount} className="px-3 py-8 text-center text-zinc-400 text-14">No appointments match your filters</td></tr>
            )}
            {!loading && sorted.map(s => {
              const isSelected = selected.has(s.id);
              return (
                <tr
                  key={s.id}
                  className={cn('hover:bg-zinc-50 cursor-pointer', isSelected && 'bg-zinc-50')}
                  onClick={() => onEdit?.(s)}
                >
                  {canBulk && (
                    <td className={tdClass} onClick={e => e.stopPropagation()}>
                      <input type="checkbox" checked={isSelected}
                        onChange={() => toggleSelect(s.id)}
                        className="w-4 h-4" style={{ accentColor: '#18181B' }} />
                    </td>
                  )}
                  <td className={cn(tdClass, 'font-medium text-zinc-900')}>
                    <ListCustomer service={s} onViewCustomer={onViewCustomer} onEdit={onEdit} />
                  </td>
                  <td className={tdClass}>{s.serviceType}</td>
                  <td className={cn(tdClass, 'u-nums')}>{fmtDate(s.scheduledDate)}</td>
                  <td className={cn(tdClass, 'u-nums')}>{fmtTime(s.windowStart)}{s.windowEnd ? `–${fmtTime(s.windowEnd)}` : ''}</td>
                  <td className={tdClass}>{s.technicianName || <span className="text-zinc-400">—</span>}</td>
                  <td className={tdClass}>
                    <StatusBadge status={s.status} />
                  </td>
                  <td className={tdClass}>
                    {isPrepaid(s) ? (
                      <span
                        className="inline-flex items-center rounded-full font-medium"
                        style={{ height: 18, padding: '0 8px', background: '#DCFCE7', color: '#166534', fontSize: 10 }}
                      >Paid</span>
                    ) : <span className="text-zinc-300">—</span>}
                  </td>
                  <td className={cn(tdClass, 'text-right u-nums')}>
                    {s.estimatedPrice != null ? `$${s.estimatedPrice.toFixed(2)}` : <span className="text-zinc-300">—</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>}

      {/* Pagination */}
      {total > 50 && (
        <div className="flex items-center justify-center gap-3 py-2">
          <button type="button" disabled={page <= 1} onClick={() => setPage(p => p - 1)}
            className="min-h-11 text-14 px-3 py-1 waves-seg-btn rounded-sm disabled:opacity-40">Prev</button>
          <span className="text-14 u-nums text-zinc-500">Page {page} of {Math.ceil(total / 50)}</span>
          <button type="button" disabled={page >= Math.ceil(total / 50)} onClick={() => setPage(p => p + 1)}
            className="min-h-11 text-14 px-3 py-1 waves-seg-btn rounded-sm disabled:opacity-40">Next</button>
        </div>
      )}
    </div>
  );
}
