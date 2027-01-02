// admin-ui-standard: v1
// Gate and access codes on the office schedule (owner ruling 2026-10-26; lines from lib/schedule-access.js).
//   ScheduleAccessLine     — one line on the Schedule list row
//   ScheduleAccessSection  — "Access" in the Details sheet (variant "sheet",
//                            with Worked / Wrong code / Add gate code / Report gate
//                            issue on gated stops) and in the
//                            desktop side panel (variant "panel", read only) and
//                            on a visit's Products (variant "card", read only)
// The section also lists the codes the office accepted for this stop (door,
// call box, visitor pass…) from GET /admin/access-codes/visits/:id, the read
// the tech app's stop brief uses; if that read fails, the block shows the
// day feed's lines alone.
// Wrong code and Add gate code post to the routes the tech app uses
// (POST /admin/neighborhood-access/visits/:id/entries[/:entryId/wrong]); the
// row says when they apply (`neighborhoodGateActions`, and `neighborhoodEntryId` on a code line).

import { useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { adminFetch } from '../../utils/admin-fetch';
import { withPassLinks } from '../../pages/tech/passLinks';
import { ACCESS_KIND_LABELS, acceptedRowsFor, accessLinesOf } from '../../lib/schedule-access';
import { ReportGateSheet, ResidentGateButton } from '../tech/GateNavigationPanel';
import { workedOn } from '../../pages/admin/gates/gateWords';
import { Button, Input, cn } from '../ui';

export function lineTag(line) {
  if (!line.neighborhood) return null;
  if (!line.unconfirmed) return 'neighborhood';
  // This stop's own report shows beside the code, where its button was.
  return line.reportedWrong && !line.failedHere ? 'reported wrong' : 'confirm on site';
}

// The list row: every code of the stop on one wrapping line, under the time.
// Amber when a neighborhood code is not confirmed yet. Rendered inside the
// row's button (phrasing content only), so a tap on it opens the stop.
export function ScheduleAccessLine({ service }) {
  const lines = accessLinesOf(service);
  if (!lines.length) return null;
  const warn = lines.some((l) => l.unconfirmed);
  return (
    <span
      data-testid="schedule-access-line"
      className={cn('mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xs border-hairline border-solid px-2.5 py-1.5 text-14', warn ? 'waves-tint-warn' : 'border-zinc-200 bg-zinc-50')}
    >
      <KeyRound size={15} strokeWidth={1.75} aria-hidden="true" className={cn('shrink-0', warn ? 'text-warn-fg' : 'text-ink-secondary')} />
      {lines.map((line, i) => (
        <span key={line.key} className="inline-flex items-baseline flex-wrap" style={{ gap: 6 }}>
          {i > 0 && <span aria-hidden="true" className="text-ink-tertiary">·</span>}
          <span className="text-ink-secondary">{line.label}</span>
          <span className={line.codeLike ? 'font-mono font-medium text-zinc-900' : 'text-zinc-900'} style={{ fontSize: line.codeLike ? 15 : 14, overflowWrap: 'anywhere' }}>
            {line.value}
          </span>
          {lineTag(line) && (
            <span className={line.unconfirmed ? 'font-medium text-warn-fg' : 'text-ink-secondary'}>{lineTag(line)}</span>
          )}
        </span>
      ))}
    </span>
  );
}

function useAcceptedCodes(service) {
  const visitId = service?.id ? String(service.id) : '';
  const [loaded, setLoaded] = useState({ key: '', rows: [] });
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!visitId) return undefined;
    let cancelled = false;
    setFailed(false);
    adminFetch(`/admin/access-codes/visits/${encodeURIComponent(visitId)}`)
      .then((data) => {
        if (!cancelled) setLoaded({ key: visitId, rows: Array.isArray(data?.accessCodes) ? data.accessCodes : [] });
      })
      .catch((err) => {
        if (cancelled) return;
        // Not found (404) or not this login's visit (403): the day feed's lines alone.
        if (err && (err.status === 404 || err.status === 403)) setLoaded({ key: visitId, rows: [] });
        else setFailed(true);
      });
    return () => { cancelled = true; };
  }, [visitId, attempt]);
  // Rows read for another stop never show on this one.
  return { rows: loaded.key === visitId ? loaded.rows : [], failed, retry: () => setAttempt((n) => n + 1) };
}

// Wrong code and Add gate code for one visit. After a change the parent's
// `onChanged` refetches the day and resolves to the visit's fresh row, which
// `onFresh` hands to the section.
function useGateActions(visitId, onChanged, onFresh) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const refresh = async () => {
    try {
      const row = await onChanged?.();
      if (row) onFresh(row);
    } catch { /* the next load of the day shows it */ }
  };
  const post = async (suffix, body, ok) => {
    setBusy(true);
    setNote(null);
    try {
      const saved = await adminFetch(`/admin/neighborhood-access/visits/${encodeURIComponent(visitId)}/entries${suffix}`, {
        method: 'POST', body: JSON.stringify(body),
      });
      setNote({ ok: typeof ok === 'function' ? ok(saved) : ok });
      await refresh();
      return true;
    } catch (err) {
      setNote({ error: err?.message || 'Could not save. Try again.' });
      // The code changed under this screen: show the current one.
      if (err?.code === 'entry_changed') await refresh();
      return false;
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    note,
    clearNote: () => setNote(null),
    reportWrong: (line) => post(`/${encodeURIComponent(line.entryId)}/wrong`, { code: line.entryCode }, 'Reported. The office will check that code.'),
    reportWorked: (line) => post(`/${encodeURIComponent(line.entryId)}/worked`, { code: line.entryCode }, 'Saved. That code is shown first from now on.'),
    // A home in no neighborhood keeps the code itself (the server says which).
    add: (code) => post('', { code }, (saved) => (saved?.scope === 'home' ? 'Saved to this home.' : "Saved to this neighborhood's gate codes.")),
  };
}

const valueClass = (codeLike) => (codeLike ? 'font-mono font-medium text-zinc-900' : 'text-zinc-900');

function PanelLine({ line }) {
  return (
    <div className="flex items-baseline gap-2 flex-wrap mt-1">
      <span className="text-14 text-ink-secondary">{line.label}</span>
      <span className={valueClass(line.codeLike)} style={{ fontSize: 15, overflowWrap: 'anywhere' }}>{line.value}</span>
      {lineTag(line) && <span className={cn('text-14', line.unconfirmed && 'text-warn-fg')}>{lineTag(line)}</span>}
    </div>
  );
}

function WrongCodeControl({ line, actions, onAsk }) {
  if (line.failedHere) return <span className="text-ink-secondary" style={{ fontSize: 14, flexShrink: 0 }}>Reported wrong</span>;
  return (
    <Button variant="row" density="comfortable" className="shrink-0" disabled={actions.busy} onClick={onAsk}>Wrong code</Button>
  );
}

// A wrong-code report is confirmed inside the sheet, never with
// window.confirm, so the operator reads the exact code before it is sent.
function WrongCodeConfirm({ line, actions, onDone }) {
  return (
    <div role="group" aria-label="Confirm wrong code" className="mt-2">
      <div className="text-14 text-ink-primary">Report {line.value} as not working? The office will check it.</div>
      <div className="flex gap-2 mt-2">
        <Button density="comfortable" disabled={actions.busy} onClick={() => { onDone(); actions.reportWrong(line); }}>Report</Button>
        <Button variant="ghost" density="comfortable" onClick={onDone}>Cancel</Button>
      </div>
    </div>
  );
}

// Rows in Details → Access are split by a bottom hairline only. Preflight is
// off, so the style is set explicitly (border-solid) with every other side at
// 0; `border-hairline` would draw a full box with the code against its edge.
function SheetLine({ line, actions, canSayWorked, confirming, onConfirming }) {
  const label = [line.label, lineTag(line)].filter(Boolean).join(' · ');
  return (
    <div className="py-2 border-0 border-b-hairline border-solid border-zinc-200">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className={cn('text-14', line.unconfirmed ? 'text-warn-fg' : 'text-ink-secondary')}>{label}</div>
          <div className={valueClass(line.codeLike)} style={{ fontSize: line.codeLike ? 18 : 15, overflowWrap: 'anywhere' }}>{line.value}</div>
          {line.lastWorkedAt && <div className="text-14 text-ink-secondary">{workedOn(line.lastWorkedAt)}</div>}
        </div>
        {actions && line.entryId && (
          <div className="flex items-center gap-2" style={{ flexShrink: 0 }}>
            {canSayWorked && (
              <Button variant="row" density="comfortable" aria-label={`${line.value} worked`} disabled={actions.busy} onClick={() => actions.reportWorked(line)}>Worked</Button>
            )}
            <WrongCodeControl line={line} actions={actions} onAsk={() => onConfirming(line.key)} />
          </div>
        )}
      </div>
      {actions && confirming && <WrongCodeConfirm line={line} actions={actions} onDone={() => onConfirming(null)} />}
    </div>
  );
}

function AcceptedRow({ row, panel }) {
  const label = ACCESS_KIND_LABELS[row.kind] || 'Access code';
  const block = panel ? undefined : 'block';
  return (
    <div className={panel ? 'mt-1' : 'py-2 border-0 border-b-hairline border-solid border-zinc-200'}>
      <div className={panel ? 'flex items-baseline gap-2 flex-wrap' : ''}>
        <span className="text-ink-secondary" style={{ fontSize: 14, display: block }}>{label}</span>
        {row.code && <span className="font-mono font-medium text-zinc-900" style={{ fontSize: panel ? 15 : 18, display: block }}>{row.code}</span>}
      </div>
      {row.instructions && (
        <div className="text-zinc-900" style={{ fontSize: 14, overflowWrap: 'anywhere' }}>
          {withPassLinks(row.instructions, { className: 'underline text-zinc-900' })}
        </div>
      )}
    </div>
  );
}

function AddGateCode({ actions }) {
  const [adding, setAdding] = useState(false);
  const [code, setCode] = useState('');
  const typed = code.trim();
  const close = () => { setAdding(false); setCode(''); };
  const save = async (e) => {
    e.preventDefault();
    if (typed && !actions.busy && await actions.add(typed)) close();
  };
  if (!adding) {
    return (
      <Button variant="row" density="comfortable" className="mt-3 w-full" disabled={actions.busy} onClick={() => { setAdding(true); actions.clearNote(); }}>Add gate code</Button>
    );
  }
  return (
    <form onSubmit={save} className="flex flex-wrap gap-2 mt-3">
      <Input
        density="comfortable"
        aria-label="Neighborhood gate code"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        inputMode="tel"
        autoComplete="off"
        maxLength={12}
        placeholder="Gate code"
        className="!w-auto flex-[1_1_140px]"
      />
      <Button type="submit" density="comfortable" disabled={actions.busy || !typed}>{actions.busy ? 'Saving…' : 'Save'}</Button>
      <Button variant="ghost" density="comfortable" disabled={actions.busy} onClick={() => { close(); actions.clearNote(); }}>Cancel</Button>
    </form>
  );
}

// A gated stop's Report gate issue sits under Add gate code (the sheet's
// gate box keeps only what its Map button does not cover).
function ReportGateIssue({ service }) {
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const entryGateId = service.gateGuidance?.entryGate?.id || null;
  return (
    <div className="mt-3">
      {!open && <ResidentGateButton variant="row" density="comfortable" className="mb-2 w-full" visitId={service.id} onSaved={setNotice} />}
      {!open && (
        <Button variant="row" density="comfortable" className="w-full" onClick={() => { setOpen(true); setNotice(''); }}>Report gate issue</Button>
      )}
      {open && <ReportGateSheet visitId={service.id} gateId={entryGateId} onClose={() => setOpen(false)} onSaved={setNotice} />}
      {notice && <div role="status" className="text-ink-secondary" style={{ fontSize: 14, marginTop: 8 }}>{notice}</div>}
    </div>
  );
}

// The gate tools the Details sheet offers for a stop, or null: Add gate code
// where the route takes one, Report gate issue on a gated stop.
function gateToolsOf(service, actions) {
  if (!actions || !service) return null;
  const add = service.neighborhoodGateActions === true;
  const report = Boolean(service.id && service.gateGuidance);
  return add || report ? { add, report } : null;
}

function GateTools({ tools, actions, service }) {
  return (
    <>
      {tools.add && <AddGateCode actions={actions} />}
      {tools.report && <ReportGateIssue key={service.id} service={service} />}
    </>
  );
}

function ActionNote({ note }) {
  if (note?.ok) return <div role="status" className="text-ink-secondary" style={{ fontSize: 14, marginTop: 8 }}>{note.ok}</div>;
  if (note?.error) return <div role="alert" className="text-alert-fg" style={{ fontSize: 14, marginTop: 8 }}>{note.error}</div>;
  return null;
}

function LoadFailed({ onRetry }) {
  return (
    <div role="alert" className="mt-2 text-14 text-alert-fg">
      Could not load this stop's accepted codes.{' '}
      <Button variant="row" density="comfortable" onClick={onRetry}>Retry</Button>
    </div>
  );
}

// `onChanged` (Details only) refetches the day after a gate change and
// resolves to this stop's fresh row, or null; the section then shows the
// fresh row's codes while the sheet keeps its own snapshot.
export function ScheduleAccessSection({ service, variant = 'sheet', actions, onChanged }) {
  const [fresh, setFresh] = useState(null);
  const current = fresh && service && String(fresh.id) === String(service.id) ? fresh : service;
  const lines = accessLinesOf(current);
  const accepted = useAcceptedCodes(current);
  const gate = useGateActions(current?.id, onChanged, setFresh);
  const [confirming, setConfirming] = useState(null);
  const panel = variant !== 'sheet';
  const rows = acceptedRowsFor(current, accepted.rows, lines);
  const act = actions && !panel ? gate : null;
  const tools = gateToolsOf(current, act);
  // With one code there is nothing to choose between, so Worked is offered only from two (owner 2026-12-24).
  const canSayWorked = new Set(lines.map((line) => line.entryId).filter(Boolean)).size > 1;

  if (!lines.length && !rows.length && !tools && !accepted.failed && !gate.note) return null;

  const items = (
    <div data-testid={`schedule-access-${variant}`}>
      {lines.map((line) => (panel
        ? <PanelLine key={line.key} line={line} />
        : <SheetLine key={line.key} line={line} actions={act} canSayWorked={canSayWorked} confirming={confirming === line.key} onConfirming={setConfirming} />))}
      {rows.map((row) => <AcceptedRow key={row.id} row={row} panel={panel} />)}
      {accepted.failed && <LoadFailed onRetry={accepted.retry} />}
      {tools && <GateTools tools={tools} actions={gate} service={current} />}
      <ActionNote note={gate.note} />
    </div>
  );

  if (variant === 'card') {
    return (
      <section className="mb-4" aria-label="Access">
        <h3 className="m-0 mb-1.5 text-18 font-semibold text-[color:var(--text-primary)]">Access</h3>
        <div className="rounded-md border border-solid border-[color:var(--border-default)] bg-[var(--surface-primary)] px-3.5 pt-2 pb-3">{items}</div>
      </section>
    );
  }
  if (panel) {
    return (
      <div className="mt-4">
        <div className="text-14 font-medium text-ink-tertiary mb-1">Access</div>
        {items}
      </div>
    );
  }
  return (
    <section className="mt-8" aria-label="Access">
      <div className="text-zinc-900 font-medium" style={{ fontSize: 20, marginBottom: 6 }}>Access</div>
      {items}
    </section>
  );
}
