import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import { formatPhone } from '../../lib/formatPhone';
import { etDatetimeLocalToISO, formatETDate, formatETDateOnly, formatETTime } from '../../lib/timezone';

const API = '/admin/call-recordings/proposals';
const PAGE = 100;
const DEFAULT_POLL_MS = 30000;
const yes = async () => true;

const nameFor = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ') || 'Caller';
const humanize = (value) => String(value || '').replace(/_/g, ' ');
const dateOnly = (value) => String(value || '').slice(0, 10);

function dateTime(date, time) {
  if (!date || !time) return null;
  return etDatetimeLocalToISO(`${dateOnly(date)}T${String(time).slice(0, 5)}`);
}

function dateLabel(value) {
  return formatETDateOnly(dateOnly(value), { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function timeLabel(value) {
  return value ? formatETTime(value) : 'time needs review';
}

function instantWindow(start, end) {
  if (!start) return 'Time needs review';
  return `${formatETDate(start, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}, ${timeLabel(start)}–${timeLabel(end)} ET`;
}

function arrivalWindow(date, start) {
  const from = dateTime(date, start);
  if (!from) return 'Time needs review';
  // Arrival promises add two hours to the Eastern clock, even across DST.
  const [hour, minute] = String(start).slice(0, 5).split(':');
  const endHour = (Number(hour) + 2) % 24;
  const endLabel = `${endHour % 12 || 12}:${minute} ${endHour >= 12 ? 'PM' : 'AM'}`;
  return `${dateLabel(date)}, ${timeLabel(from)}–${endLabel} ET`;
}

function address(property) {
  if (!property) return 'Property needs review';
  return [property.address_line1, property.address_line2, property.city, property.state, property.zip].filter(Boolean).join(', ');
}

function candidateLabel(candidate) {
  const current = candidate.current_window
    ? instantWindow(candidate.current_window.start_at, candidate.current_window.end_at)
    : `${dateLabel(candidate.scheduled_date)} · time needs review`;
  return `${candidate.service_name || 'Service'} · ${current} · ${address(candidate.display_address)}`;
}

function occurrenceLabel(occurrence) {
  return `${staffWindow(occurrence.from_date, occurrence.from_start, occurrence.from_end)} → ${staffWindow(occurrence.to_date, occurrence.to_start, occurrence.to_end)}`;
}

function staffWindow(date, start, end) {
  return `${dateLabel(date)} at ${timeLabel(dateTime(date, start))}–${timeLabel(dateTime(date, end))} ET`;
}

function callTime(value) {
  if (!value) return 'time needs review';
  return `${formatETDate(value, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}, ${formatETTime(value)} ET`;
}

function resultMessage(result, row) {
  if (result?.outcome === 'applied') {
    return `Applied: ${nameFor(row)}'s appointment moved to ${arrivalWindow(result.newDate, result.newWindow?.start)}. No immediate message was sent; normal reminders continue. ${(result.warnings || []).join(' ')}`.trim();
  }
  if (result?.outcome === 'noop') return 'No appointment changed: it already matches the caller’s requested time. The proposal is resolved.';
  return '';
}

function skipMessage(reason) {
  const known = {
    already_applied: 'this request was already applied',
    changed_before_apply: 'the appointment changed before the move',
    handled_after_call: 'the request was handled after the call',
    prior_application_requires_review: 'an earlier application needs review',
  };
  return `Nothing changed: ${known[reason] || humanize(reason) || 'the request needs review'}. Review the refreshed proposal.`;
}

function validPreview(result, visitId) {
  if (!result) return false;
  const { selected, customer, series, overlap, new_window: target } = result;
  if ([selected, customer, series, overlap, target].some((value) => !value)) return false;
  const current = selected.current_window;
  return [
    result.visit_id === visitId, selected.id === visitId,
    /^[a-f0-9]{64}$/.test(String(result.preview_hash)),
    /^\d{4}-\d{2}-\d{2}$/.test(String(result.new_date)), target.start, target.end,
    selected.status, selected.scheduled_date, selected.service_name,
    // No quote check: a technician's preview carries none (owner 2026-11-04, D1 A).
    selected.display_address?.address_line1, customer.id,
    current === null || (current?.start_at && current?.end_at),
    typeof series.collective === 'boolean',
    series.collective !== true || (Array.isArray(series.occurrenceIds) && Array.isArray(series.occurrences)
      && Array.isArray(series.conflicts) && series.conflicts.length === series.conflictCount
      && series.conflicts.every((conflict) => conflict.occurrenceId && conflict.date && conflict.appointments?.length > 0)),
    Number.isInteger(overlap.count) && overlap.count >= 0,
    Array.isArray(overlap.appointments) && overlap.appointments.length === overlap.count,
  ].every(Boolean);
}

function CandidateReview({ candidates, selected, selection, busy, who, ui, onSelection, row }) {
  const { Select, Text } = ui;
  if (!candidates.length) return <Text tone="alert">No eligible appointment is available. Review this request in the schedule.</Text>;
  return <>
    <label className="block space-y-1">
      <Text tone="muted">Appointment discussed on the call</Text>
      <Select aria-label={`Appointment discussed for ${who}`} value={selection} disabled={!!busy}
        onChange={(event) => onSelection(row, event.target.value)}>
        <option value="">Select the appointment discussed…</option>
        {candidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidateLabel(candidate)}</option>)}
      </Select>
    </label>
    {selected && <Text tone="muted">Current appointment: {candidateLabel(selected)} · {humanize(selected.status)}</Text>}
    {selected && !selected.display_address?.address_line1 && <Text tone="alert">The appointment address needs review. Use the schedule editor.</Text>}
  </>;
}

function SeriesReview({ series, Text }) {
  const occurrences = series?.occurrences || [];
  if (series?.collective !== true) return <Text tone="muted">Appointment impact: only the selected appointment will move.</Text>;
  const movableCount = Number(series.movableCount) || occurrences.length;
  const skipped = Number(series.skippedCount) || 0;
  const exceptions = Number(series.exceptionCount) || 0;
  const conflicts = Number(series.conflictCount) || 0;
  return <>
    <Text tone="title">Recurring plan impact ({movableCount} visit{movableCount === 1 ? '' : 's'})</Text>
    <Text tone="muted">Booked service times are listed below. Each customer arrival window starts at the listed time and spans two hours.</Text>
    <div className="space-y-1">{occurrences.map((occurrence) => <Text key={occurrence.id}>{occurrenceLabel(occurrence)}</Text>)}</div>
    {skipped > 0 && <Text tone="muted">{skipped} in-progress or skipped visit{skipped === 1 ? '' : 's'} will stay put.</Text>}
    {exceptions > 0 && <Text tone="muted">{exceptions} date exception{exceptions === 1 ? '' : 's'} will move with the plan.</Text>}
    {conflicts > 0 && <Text tone="alert">{conflicts} landing date{conflicts === 1 ? '' : 's'} {conflicts === 1 ? 'has' : 'have'} schedule warnings.</Text>}
    {(series.conflicts || []).map((conflict) => <div key={conflict.occurrenceId} className="space-y-1">
      <Text tone="alert">Recurring schedule warning on {dateLabel(conflict.date)}:</Text>
      {conflict.appointments.map((appointment) => <Text key={appointment.id} tone="alert">
        {appointment.service_name}{!String(appointment.id).startsWith('infeasible:') && <> · {staffWindow(conflict.date, appointment.window_start, appointment.window_end)} · {humanize(appointment.status)}</>}
      </Text>)}
    </div>)}
  </>;
}

function PreviewReview({ preview, who, Text }) {
  if (!preview) return null;
  return <div className="space-y-2" aria-label={`Preview for ${who}`}>
    <Text tone="title">Proposed change</Text>
    <Text>New arrival window: {arrivalWindow(preview.new_date, preview.new_window?.start)}</Text>
    {preview.from && <Text tone="muted">Staff booking: {staffWindow(preview.from.date, preview.from.start, preview.from.end)} → {staffWindow(preview.new_date, preview.new_window?.start, preview.new_window?.end)}</Text>}
    <SeriesReview series={preview.series} Text={Text} />
    {preview.overlap.count > 0 && <div className="space-y-1">
      <Text tone="alert">Selected appointment has {preview.overlap.count} schedule warning{preview.overlap.count === 1 ? '' : 's'}:</Text>
      {preview.overlap.appointments.map((appointment) => <Text key={appointment.id} tone="alert">
        {appointment.service_name}{!String(appointment.id).startsWith('infeasible:') && <> · {instantWindow(appointment.current_window?.start_at, appointment.current_window?.end_at)} · {humanize(appointment.status)}</>}
      </Text>)}
    </div>}
    <Text tone="muted">Schedule warnings are advisory; applying this change keeps other appointments on the calendar.</Text>
  </div>;
}


// A technician's proposal carries no transcript quote: it reads the request in plain words.
function RequestLines({ requested, quote, Text }) {
  if (!quote) return <Text>Requested time: {requested}</Text>;
  return <>
    <Text>Requested time identified from transcript: {requested}</Text>
    <Text>Transcript excerpt attributed to the caller (speaker attribution may be inferred): “{quote}”</Text>
    <Text tone="muted">Verify the speaker attribution and call context before applying this change.</Text>
  </>;
}

const CANCEL_CUSTOMER_NOTICE = {
  may_send: 'Customer notice: the shared cancellation hook may text the customer.',
  none: 'Customer notice: none.',
};
const CANCEL_TECH_NOTICE = {
  may_notify: 'Technician notice: the assigned technician may be notified.',
  none: 'Technician notice: none.',
};

function CancelProposalCard({ row, ui, busy, selection, onSelection, preview, onStartConfirm, onConfirmCancel, onDismiss, openCall }) {
  const { Card, Button, Text, Link } = ui;
  const ready = Boolean(preview && preview.confirm_cancel && preview.visit_id === selection);
  const previewed = ready ? preview.selected : null;
  const who = nameFor(ready ? preview.customer : row);
  const candidates = (row.candidates || []).map((c) => (previewed && c.id === previewed.id ? previewed : c));
  const selected = candidates.find((candidate) => candidate.id === selection);
  const quote = (ready && preview.quote) || row.proposal?.quote;
  const canPreview = !busy && Boolean(selected?.display_address?.address_line1);

  return <Card>
    <Text tone="title">Cancel request · {who}</Text>
    <Text>{quote ? `Transcript excerpt attributed to the caller (speaker attribution may be inferred): “${quote}”` : 'Caller requested to cancel an upcoming appointment.'}</Text>
    <Text tone="muted">Verify the speaker attribution and call context before cancelling this visit. Call {callTime(row.call_at)}{row.phone ? ` · Customer primary phone: ${formatPhone(row.phone)}` : ''}</Text>

    <CandidateReview {...{ candidates, selected, selection, busy, who, ui, onSelection, row }} />

    {ready && <div className="space-y-1">
      <Text tone="alert">Confirm cancellation of: {candidateLabel(previewed)}</Text>
      <Text tone="muted">{CANCEL_CUSTOMER_NOTICE[preview.customer_notice] || CANCEL_CUSTOMER_NOTICE.none} {CANCEL_TECH_NOTICE[preview.technician_notice] || CANCEL_TECH_NOTICE.none}</Text>
      <Text tone="muted">Visits with invoices, card fees, credits, or linked follow-ups stay protected and must be cancelled from the Schedule editor.</Text>
    </div>}

    <div className="flex md:flex-wrap gap-2 u-mobile-slider u-action-row">
      <Button secondary={ready} disabled={!canPreview} onClick={() => onStartConfirm(row, selected)}>{ready ? 'Refresh preview' : 'Review cancel'}</Button>
      {ready && <Button disabled={!!busy} onClick={() => onConfirmCancel(row, preview)}>Confirm cancel</Button>}
      {openCall && <Link href={`/admin/communications#tab=calls&call=${row.call_log_id}`}>Open call</Link>}
      <Button secondary quiet disabled={!!busy} onClick={() => onDismiss(row)}>Dismiss proposal</Button>
    </div>
  </Card>;
}

function ProposalCard({ row, ui, busy, selection, onSelection, preview, onPreview, onApply, onDismiss, openCall }) {
  const { Card, Button, Text, Link } = ui;
  const who = nameFor(preview?.customer || row);
  const candidates = (row.candidates || []).map((candidate) => candidate.id === preview?.selected.id ? preview.selected : candidate);
  const selected = candidates.find((candidate) => candidate.id === selection) || null;
  const requested = preview ? arrivalWindow(preview.new_date, preview.new_window.start)
    : instantWindow(row.requested_window?.start_at, row.requested_window?.end_at);
  const quote = preview?.quote || row.proposal?.quote;

  return <Card>
    <Text tone="title">Reschedule request · {who}</Text>
    <RequestLines requested={requested} quote={quote} Text={Text} />
    <Text tone="muted">Call {callTime(row.call_at)}{row.phone ? ` · Customer primary phone: ${formatPhone(row.phone)}` : ''}</Text>

    <CandidateReview {...{ candidates, selected, selection, busy, who, ui, onSelection, row }} />

    <PreviewReview preview={preview} who={who} Text={Text} />

    <div className="flex md:flex-wrap gap-2 u-mobile-slider u-action-row">
      <Button secondary={!!preview} disabled={!!busy || !selected?.display_address?.address_line1} onClick={() => onPreview(row, selected)}>{preview ? 'Refresh preview' : 'Preview change'}</Button>
      {preview && <Button disabled={!!busy} onClick={() => onApply(row, preview)}>Apply change</Button>}
      {openCall && <Link href={`/admin/communications#tab=calls&call=${row.call_log_id}`}>Open call</Link>}
      <Button secondary quiet disabled={!!busy} onClick={() => onDismiss(row)}>Dismiss proposal</Button>
    </div>
  </Card>;
}

// `openCall` = the viewer may open the call behind a proposal (admin-only).
// `confirm` asks before a Dismiss; the field page dismisses in one tap.
export default function RescheduleProposalCards({ ui, pollMs = DEFAULT_POLL_MS, openCall = true, onOpenCount, confirm = yes }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [listFailed, setListFailed] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(null);
  const [loading, setLoading] = useState(false);
  const [selections, setSelections] = useState({});
  const [previews, setPreviews] = useState({});
  const request = useRef(0);
  const reading = useRef(false);
  const pages = useRef(1);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const dataRef = useRef(data);
  const selectionsRef = useRef(selections);
  const previewsRef = useRef(previews);

  const replacePreviews = useCallback((value) => {
    const next = typeof value === 'function' ? value(previewsRef.current) : value;
    previewsRef.current = next;
    setPreviews(next);
  }, []);

  useEffect(() => { selectionsRef.current = selections; }, [selections]);
  const proposals = data?.proposals || [];
  useEffect(() => { onOpenCount?.(proposals.length); return () => onOpenCount?.(0); }, [proposals.length, onOpenCount]);

  const reconcile = useCallback((rows, { invalidate = false } = {}) => {
    setSelections((old) => {
      const next = {};
      for (const row of rows) {
        const candidateIds = new Set((row.candidates || []).map((candidate) => candidate.id));
        // Every selection came from staff, including a sole candidate. A
        // later candidate cannot turn an inferred match into authorization.
        next[row.id] = candidateIds.has(old[row.id]) ? old[row.id] : '';
      }
      selectionsRef.current = next;
      return next;
    });
    replacePreviews((old) => {
      if (invalidate) return {};
      const next = {};
      for (const row of rows) {
        if (old[row.id]) next[row.id] = old[row.id];
      }
      return next;
    });
  }, [replacePreviews]);

  const fetchPage = useCallback((page) => adminFetch(`${API}?offset=${page * PAGE}`), []);
  const load = useCallback(async ({ page = 0, count = 1, invalidate = true } = {}) => {
    if (page > 0 && reading.current) return;
    const seq = ++request.current;
    reading.current = true;
    setLoading(true);
    if (invalidate) replacePreviews({});
    try {
      let next;
      const rows = page > 0 ? [...dataRef.current.proposals] : [];
      let fetchedThrough = page;
      for (let index = page; index < page + count; index += 1) {
        next = await fetchPage(index);
        if (!mounted.current || seq !== request.current) return;
        fetchedThrough = index + 1;
        rows.push(...next.proposals);
        if (!next.has_more) break;
      }
      pages.current = Math.max(1, fetchedThrough);
      dataRef.current = { ...next, proposals: rows };
      setData(dataRef.current);
      reconcile(rows, { invalidate });
      setError('');
      setListFailed(false);
    } catch {
      if (mounted.current && seq === request.current) setListFailed(true);
    } finally {
      if (seq === request.current) {
        reading.current = false;
        if (mounted.current) setLoading(false);
      }
    }
  }, [fetchPage, reconcile, replacePreviews]);

  const refresh = useCallback(() => load({ count: pages.current }), [load]);
  const refreshRef = useRef(refresh);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);

  useEffect(() => {
    mounted.current = true;
    load({ page: 0, invalidate: false });
    const tick = () => {
      const reviewing = Object.values(previewsRef.current).some(Boolean);
      if (!document.hidden && !busyRef.current && !reading.current && !reviewing) refreshRef.current();
    };
    const timer = setInterval(tick, pollMs);
    window.addEventListener('focus', tick);
    return () => {
      mounted.current = false;
      request.current += 1;
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  }, [fetchPage, load, pollMs]);

  const begin = (id) => {
    if (busyRef.current) return false;
    // An action owns the card snapshot from here. A list read that started
    // earlier may still finish, but its sequence can no longer repaint this
    // review with rows fetched before the action began.
    request.current += 1;
    reading.current = false;
    setLoading(false);
    busyRef.current = true;
    setBusy(id);
    setError('');
    setNotice('');
    return true;
  };
  const finish = () => {
    busyRef.current = false;
    if (mounted.current) setBusy(null);
  };
  const refreshAfterError = async (message) => {
    if (!mounted.current) return;
    replacePreviews({});
    await refreshRef.current();
    if (mounted.current) setError(message);
  };
  const select = (row, visitId) => {
    selectionsRef.current = { ...selectionsRef.current, [row.id]: visitId };
    setSelections(selectionsRef.current);
    replacePreviews((old) => ({ ...old, [row.id]: null }));
    setError('');
    setNotice('');
  };
  const preview = async (row, candidate) => {
    if (!candidate || !begin(row.id)) return;
    const selectedId = candidate.id;
    replacePreviews((old) => ({ ...old, [row.id]: null }));
    try {
      const result = await adminFetch(`${API}/${row.id}/preview`, {
        method: 'POST', body: JSON.stringify({ visit_id: selectedId }),
      });
      if (!mounted.current || selectionsRef.current[row.id] !== selectedId) return;
      if (!validPreview(result, selectedId)) throw new Error('The preview was incomplete. Try again.');
      replacePreviews((old) => ({ ...old, [row.id]: result }));
    } catch (err) {
      if (mounted.current) setError(err.message || 'Could not preview this change.');
    } finally { finish(); }
  };
  const apply = async (row, reviewed) => {
    if (!begin(row.id)) return;
    try {
      const result = await adminFetch(`${API}/${row.id}/apply`, {
        method: 'POST', body: JSON.stringify({ visit_id: reviewed.visit_id, preview_hash: reviewed.preview_hash }),
      });
      if (!mounted.current) return;
      replacePreviews((old) => ({ ...old, [row.id]: null }));
      if (result?.outcome === 'skipped') {
        await refreshRef.current();
        if (mounted.current) setError(skipMessage(result.reason));
      } else {
        const message = resultMessage(result, reviewed.customer);
        if (!message) throw new Error('The server did not confirm the appointment change.');
        setNotice(message);
        await refreshRef.current();
      }
    } catch (err) {
      await refreshAfterError(err.message || 'The proposal was not applied.');
    } finally { finish(); }
  };
  const startCancelConfirm = async (row, candidate) => {
    if (!candidate || !begin(row.id)) return;
    const selectedId = candidate.id;
    replacePreviews((old) => ({ ...old, [row.id]: null }));
    try {
      const result = await adminFetch(`${API}/${row.id}/preview-cancel`, {
        method: 'POST', body: JSON.stringify({ visit_id: selectedId, expected_at: row.updated_at }),
      });
      if (!mounted.current || selectionsRef.current[row.id] !== selectedId) return;
      if (!result || result.visit_id !== selectedId || !result.selected || !result.customer || !/^[a-f0-9]{64}$/.test(String(result.preview_hash || ''))) {
        throw new Error('The cancellation preview was incomplete. Try again.');
      }
      replacePreviews((old) => ({ ...old, [row.id]: { ...result, confirm_cancel: true } }));
    } catch (err) {
      if (mounted.current) setError(err.message || 'Could not review this cancellation.');
    } finally { finish(); }
  };
  const confirmCancel = async (row, reviewed) => {
    if (!reviewed?.visit_id || !reviewed?.preview_hash || !begin(row.id)) return;
    try {
      const result = await adminFetch(`${API}/${row.id}/confirm-cancel`, {
        method: 'POST', body: JSON.stringify({ visit_id: reviewed.visit_id, expected_at: row.updated_at, preview_hash: reviewed.preview_hash }),
      });
      if (!mounted.current) return;
      replacePreviews((old) => ({ ...old, [row.id]: null }));
      if (result?.outcome !== 'cancelled') throw new Error('The server did not confirm the cancellation.');
      setNotice(`Cancelled ${nameFor(reviewed.customer || row)}'s appointment (${candidateLabel(reviewed.selected)}).`);
      await refreshRef.current();
    } catch (err) {
      await refreshAfterError(err.message || 'The cancellation was not applied.');
    } finally { finish(); }
  };
  const dismiss = async (row) => {
    const request = row.card_kind === 'cancel_proposal' ? 'cancellation' : 'reschedule';
    if (!(await confirm(`Dismiss the ${request} request from ${nameFor(row)}? No appointment changes.`, { confirmLabel: 'Dismiss' }))) return;
    if (!begin(row.id)) return;
    try {
      await adminFetch(`${API}/${row.id}/dismiss`, {
        method: 'POST', body: JSON.stringify({ expected_at: row.updated_at }),
      });
      if (!mounted.current) return;
      setNotice(`Dismissed the ${row.card_kind === 'cancel_proposal' ? 'cancellation request' : 'reschedule proposal'}. No appointment changed.`);
      await refreshRef.current();
    } catch (err) {
      await refreshAfterError(err.message || 'The proposal was not dismissed.');
    } finally { finish(); }
  };

  const { Button, Text } = ui;
  if (![proposals.length, error, notice, listFailed].some(Boolean)) return null;

  return <section aria-label="Reschedule proposals" className="space-y-3 mb-5">
    <Text tone="title">Reschedule proposals</Text>
    {listFailed && <div role="alert" className="space-y-2"><Text tone="alert">Reschedule proposals could not load.</Text>
      <Button secondary disabled={!!busy || loading} onClick={refresh}>Retry</Button></div>}
    {error && <div role="alert"><Text tone="alert">{error}</Text></div>}
    {notice && <div role="status"><Text>{notice}</Text></div>}
    {proposals.map((row) => (row.card_kind === 'cancel_proposal'
      ? <CancelProposalCard
        openCall={openCall}
        key={row.id}
        row={row}
        ui={ui}
        busy={busy}
        selection={selections[row.id] || ''}
        onSelection={select}
        preview={previews[row.id] || null}
        onStartConfirm={startCancelConfirm}
        onConfirmCancel={confirmCancel}
        onDismiss={dismiss}
      />
      : <ProposalCard
        openCall={openCall}
        key={row.id}
        row={row}
        ui={ui}
        busy={busy}
        selection={selections[row.id] || ''}
        onSelection={select}
        preview={previews[row.id] || null}
        onPreview={preview}
        onApply={apply}
        onDismiss={dismiss}
      />))}
    {data?.has_more && <Button secondary disabled={!!busy || loading} onClick={() => load({ page: pages.current, invalidate: false })}>Load more proposals</Button>}
  </section>;
}
