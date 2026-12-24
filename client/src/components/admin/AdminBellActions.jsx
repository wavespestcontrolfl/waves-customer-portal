// admin-ui-standard: v1
import { Suspense, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useIntelligenceBarActions } from '../../hooks/useIntelligenceBarPageData';
import { staffRoleFromToken } from '../../lib/adminAlertRow';
import { lazyPanel } from '../LazyPanel';
import AuthenticatedCallAudio from './AuthenticatedCallAudio';

// Loaded on the first Text tap: the bell also ships with the customer portal.
const AdminBellText = lazyPanel(() => import('./AdminBellText'));

// Close-only server actions share identical fenced close + commitment-settle
// behavior with Done (server/services/admin-alert-buttons.js CLOSE_NOTES).
const CLOSE_ACTION_IDS = new Set(['handled', 'called_back']);

// Short bell labels for server buttons whose stored label is long (rows raised before keep the old label).
const SHORT_LABELS = { save: 'Save', one_visit: 'One visit' };
const BTN = 'admin-bell-btn admin-bell-btn--primary waves-focus-ring';

export function partitionAdminRowActions(actions = []) {
  const mainActions = [];
  let closeAction = null;
  for (const action of actions) {
    if (!closeAction && CLOSE_ACTION_IDS.has(action.id)) closeAction = action;
    else mainActions.push(action);
  }
  return { mainActions, closeAction };
}

function stopEvent(e) {
  e.stopPropagation();
}

// Explain: the Ask box at the top of the page answers, so the bell closes. A box in use keeps the bell open and says so.
// The Ask bar's alert tool is office only, so a technician's bell has none.
function ExplainButton({ n, onAsked, onInUse }) {
  const { askAlertRef } = useIntelligenceBarActions();
  if (!askAlertRef || staffRoleFromToken() !== 'admin') return null;
  return (
    <button
      type="button"
      className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring"
      onClick={() => (askAlertRef.current?.(n.id) ? onAsked?.() : onInUse())}
    >
      Explain
    </button>
  );
}

function MoreMenuPanel({
  n, detailOpen, onToggleDetail, reportLink, onOpenReport,
  onClose, onAsked,
}) {
  const [askInUse, setAskInUse] = useState(false);
  return (
    <div
      className="admin-bell-more-panel"
      data-modal-escape-owned="true"
      onClick={stopEvent}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="admin-bell-more-actions">
        {/* Every card clamps its title, quote and body, so every row can show its full text. */}
        <button
          type="button"
          aria-expanded={detailOpen}
          className="admin-bell-btn admin-bell-btn--ghost waves-focus-ring"
          onClick={onToggleDetail}
        >
          {detailOpen ? 'Hide full text' : 'Show full text'}
        </button>
        <ExplainButton n={n} onAsked={onAsked} onInUse={() => setAskInUse(true)} />
        {reportLink && (
          <button
            type="button"
            className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring"
            onClick={(e) => onOpenReport(e, n, reportLink)}
          >
            Full report
          </button>
        )}
      </div>
      {askInUse && <div role="status" style={{ fontSize: 14, lineHeight: 1.4 }}>The Ask box is in use. Clear it, then tap Explain again.</div>}
    </div>
  );
}

export function AdminVoicemailListen({ recordingId, isMobile, onListen }) {
  return (
    <div className="admin-bell-voicemail" onClick={stopEvent} onKeyDown={stopEvent}>
      <AuthenticatedCallAudio
        recordingId={recordingId}
        aria-label="Voicemail"
        loadLabel="Listen"
        playOnLoad
        onLoadStart={onListen}
        style={{ width: '100%', height: isMobile ? 44 : 36 }}
        buttonStyle={{
          padding: isMobile ? '0 14px' : '6px 13px',
          minHeight: 44,
          minWidth: 44,
          width: isMobile ? '100%' : undefined,
          borderRadius: 10,
          fontSize: 14,
          fontWeight: 600,
          background: 'var(--waves-gold)',
          color: 'var(--waves-gold-ink)',
          border: '1px solid var(--waves-gold)',
        }}
      />
    </div>
  );
}

function ConfirmActionBar({ confirming, busy, busyId, onConfirm, onCancel }) {
  return (
    <div
      role="group"
      aria-label="Alert actions"
      data-modal-escape-owned="true"
      onClick={stopEvent}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' && !busy) onCancel();
      }}
    >
      <div className="admin-bell-confirm-prompt">{confirming.prompt}</div>
      <div className="admin-bell-actions">
        <button
          type="button"
          className="admin-bell-btn admin-bell-btn--primary waves-focus-ring"
          disabled={busy}
          onClick={onConfirm}
        >
          {busyId === confirming.id ? '\u2026' : confirming.label}
        </button>
        <button
          type="button"
          className="admin-bell-btn admin-bell-btn--ghost waves-focus-ring"
          disabled={busy}
          onClick={(e) => { e.stopPropagation(); e.preventDefault(); onCancel(); }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

function PrimaryActionButtons({ n, replyHref, draftQuoteUrl, openHref, openLabel, mainActions, keepOpen, busy, busyId, onReply, onText, onOpenReport, onOpen, onTapAction }) {
  // A bell card opens on a tap anywhere, so its other actions replace Open. `keepOpen`: the card itself does not open.
  const showOpen = openHref && (keepOpen || (!replyHref && !draftQuoteUrl && mainActions.length === 0));
  return (
    <>
      {replyHref && (
        <button type="button" className={BTN} disabled={busy} onClick={(e) => onReply?.(e, replyHref)}>
          Text
        </button>
      )}
      {draftQuoteUrl && (
        <button type="button" className={BTN} disabled={busy} onClick={(e) => onOpenReport(e, n, draftQuoteUrl)}>
          Quote
        </button>
      )}
      {mainActions.map((a) => (
        <button key={a.id} type="button" className={BTN} disabled={busy} onClick={(e) => onTapAction(e, a)}>
          {busyId === a.id ? '\u2026' : SHORT_LABELS[a.id] || a.label}
        </button>
      ))}
      {onText && (
        <button type="button" className={BTN} disabled={busy} onClick={onText}>
          {n.text === 'estimate' ? 'Send' : 'Text'}
        </button>
      )}
      {showOpen && (
        <button type="button" className={BTN} onClick={onOpen}>
          {openLabel}
        </button>
      )}
    </>
  );
}

function CloseRowButton({ n, closeAction, allowDone, doneBusy, busy, busyId, onTapAction, onDone }) {
  if (closeAction) {
    return (
      <button
        type="button"
        className="admin-bell-btn admin-bell-btn--done waves-focus-ring"
        disabled={busy}
        onClick={(e) => onTapAction(e, closeAction)}
      >
        {busyId === closeAction.id ? '\u2026' : closeAction.label}
      </button>
    );
  }
  if (!allowDone) return null;
  return (
    <button
      type="button"
      className="admin-bell-btn admin-bell-btn--done waves-focus-ring"
      disabled={doneBusy}
      onClick={(e) => onDone(e, n)}
    >
      {doneBusy ? 'Saving\u2026' : 'Done'}
    </button>
  );
}

// Hides the row until this afternoon or tomorrow. A customer's next text brings it back sooner.
function LaterButton({ n, busy, onLater }) {
  const [saving, setSaving] = useState(false);
  const tap = async () => {
    setSaving(true);
    await onLater(n);
    setSaving(false);
  };
  return <button type="button" className="admin-bell-btn admin-bell-btn--done waves-focus-ring" disabled={busy || saving} onClick={tap}>Later</button>;
}

// Sits in the row header, outside the action bar, so it stops its own events from reaching the row's open.
export function MoreToggleButton({ moreOpen, setMoreOpen }) {
  return (
    <button
      type="button"
      aria-expanded={moreOpen}
      aria-label="More actions"
      data-modal-escape-owned={moreOpen ? 'true' : undefined}
      className="admin-bell-btn admin-bell-btn--more waves-focus-ring"
      onClick={(e) => { e.stopPropagation(); setMoreOpen(!moreOpen); }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' && moreOpen) setMoreOpen(false);
      }}
    >
      <MoreHorizontal size={18} aria-hidden="true" />
    </button>
  );
}

function useRowActionRunner(onRunAction) {
  const [confirmId, setConfirmId] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [failed, setFailed] = useState(false);
  const busyRef = useRef(false);

  const sendAction = async (e, action) => {
    e.stopPropagation();
    e.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(action.id);
    setFailed(false);
    let outcome = 'failed';
    try { outcome = await onRunAction(e, action); } catch { /* inline error */ }
    busyRef.current = false;
    setBusyId(null);
    setConfirmId(null);
    setFailed(outcome === 'failed');
  };

  const tapAction = (e, action) => {
    if (typeof action.prompt === 'string' && action.prompt) {
      e.stopPropagation();
      e.preventDefault();
      if (!busyRef.current) setConfirmId(action.id);
      return;
    }
    sendAction(e, action);
  };

  return {
    confirmId, setConfirmId, busyId, busy: busyId !== null, failed, sendAction, tapAction,
  };
}

export default function AdminBellActions(props) {
  const {
    n, actions = [], replyHref, draftQuoteUrl, openHref, openLabel, fullText, reportLink, allowDone,
    moreOpen, setMoreOpen, detailOpen, setDetailOpen,
    onReply, onRunAction, onDone, onLater, onOpenReport, onOpen, onAsked, keepOpen, doneBusy,
  } = props;
  const runner = useRowActionRunner(onRunAction);
  const [texting, setTexting] = useState(false);

  const confirming = runner.confirmId ? actions.find((a) => a.id === runner.confirmId) : null;
  const { mainActions, closeAction } = partitionAdminRowActions(actions);
  const errorEl = runner.failed ? <div role="alert" className="admin-bell-error">Couldn&apos;t do that. Try again.</div> : null;

  if (texting) {
    return (
      <Suspense fallback={<div role="status" className="admin-bell-done-sub mt-2">Loading</div>}>
        <AdminBellText n={n} onSent={(note) => { setTexting(false); onDone(null, n, note); }} onClose={() => setTexting(false)} />
      </Suspense>
    );
  }
  if (confirming) {
    return (
      <>
        <ConfirmActionBar
          confirming={confirming}
          busy={runner.busy}
          busyId={runner.busyId}
          onConfirm={(e) => runner.sendAction(e, confirming)}
          onCancel={() => runner.setConfirmId(null)}
        />
        {errorEl}
      </>
    );
  }

  return (
    <div onClick={stopEvent} onKeyDown={stopEvent}>
      {detailOpen && fullText && <div className="admin-bell-full-detail">{fullText}</div>}
      <div role="group" aria-label="Alert actions" className="admin-bell-actions">
        <PrimaryActionButtons
          n={n} replyHref={replyHref} draftQuoteUrl={draftQuoteUrl} openHref={openHref} openLabel={openLabel}
          mainActions={mainActions} keepOpen={keepOpen} busy={runner.busy} busyId={runner.busyId}
          onReply={onReply} onText={n.text && !replyHref ? () => setTexting(true) : null} onOpenReport={onOpenReport} onOpen={onOpen} onTapAction={runner.tapAction}
        />
        {onLater && allowDone && <LaterButton n={n} busy={runner.busy} onLater={onLater} />}
        <CloseRowButton
          n={n} closeAction={closeAction} allowDone={allowDone} doneBusy={doneBusy}
          busy={runner.busy} busyId={runner.busyId} onTapAction={runner.tapAction} onDone={onDone}
        />
      </div>
      {moreOpen && (
        <MoreMenuPanel
          n={n} detailOpen={detailOpen}
          onToggleDetail={() => setDetailOpen((v) => !v)}
          reportLink={reportLink} onOpenReport={onOpenReport}
          onClose={() => setMoreOpen(false)} onAsked={onAsked}
        />
      )}
      {errorEl}
    </div>
  );
}
