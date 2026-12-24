// admin-ui-standard: v1
import { useId, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useIntelligenceBarActions } from '../../hooks/useIntelligenceBarPageData';
import { staffRoleFromToken } from '../../lib/adminAlertRow';
import AuthenticatedCallAudio from './AuthenticatedCallAudio';

const NOTE_MAX = 500;
const COPY_LABEL = 'Send a copy to Claude (read-only)';
const COPY_HINT = 'Your alert stays in your bell. A locked Claude tab reads a copy and writes a plan for you. It changes nothing.';
const SEND_HINT = 'Moves it out of your bell. A Claude tab opens on the Mac within about 10 minutes.';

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

function ClaudeComposer({ n, copy, onSend, onClose }) {
  const [note, setNote] = useState('');
  const [state, setState] = useState(null);
  const noteId = useId();
  const sending = state === 'sending';

  const submit = async () => {
    setState('sending');
    const result = await onSend(n, note.trim());
    if (result === 'failed') setState('failed');
    else onClose();
  };

  return (
    <div
      className="admin-bell-claude-box"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' && !sending) onClose();
      }}
    >
      <label htmlFor={noteId} className="admin-bell-claude-label">Note for Claude (optional)</label>
      <textarea
        id={noteId}
        className="admin-bell-claude-input"
        value={note}
        maxLength={NOTE_MAX}
        rows={3}
        disabled={sending}
        onChange={(e) => setNote(e.target.value)}
      />
      <div className="admin-bell-claude-hint" style={{ textAlign: 'right' }}>{note.length}/{NOTE_MAX}</div>
      <div className="admin-bell-more-actions">
        <button type="button" className="admin-bell-btn admin-bell-btn--primary waves-focus-ring" onClick={submit} disabled={sending}>
          {sending ? 'Sending\u2026' : 'Send'}
        </button>
        <button type="button" className="admin-bell-btn admin-bell-btn--ghost waves-focus-ring" onClick={onClose} disabled={sending}>
          Cancel
        </button>
      </div>
      <div className="admin-bell-claude-hint">{copy ? COPY_HINT : SEND_HINT}</div>
      {state === 'failed' && <div role="alert" className="admin-bell-error">Couldn&apos;t send it. Try again.</div>}
    </div>
  );
}

// Explain: the Ask box at the top of the page answers, so the bell closes. A box in use keeps the bell open and says so.
// The Ask bar's alert tool is office only, so a technician's bell has none.
function ExplainButton({ n, onAsked }) {
  const { askAlertRef } = useIntelligenceBarActions();
  const [inUse, setInUse] = useState(false);
  if (!askAlertRef || staffRoleFromToken() !== 'admin') return null;
  return (
    <>
      <button
        type="button"
        className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring"
        onClick={() => (askAlertRef.current?.(n.id) ? onAsked?.() : setInUse(true))}
      >
        Explain
      </button>
      {inUse && <div role="status" className="admin-bell-claude-hint">The Ask box is in use. Clear it, then tap Explain again.</div>}
    </>
  );
}

function MoreMenuPanel({
  n, detailOpen, onToggleDetail, reportLink, onOpenReport,
  canSendToClaude, canCopyToClaude, onSendToClaude, onSendCopyToClaude,
  claudeOpen, setClaudeOpen, onCloseAll, onAsked,
}) {
  const showCopy = !canSendToClaude && canCopyToClaude;
  return (
    <div
      className="admin-bell-more-panel"
      data-modal-escape-owned="true"
      onClick={stopEvent}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onCloseAll();
      }}
    >
      {claudeOpen ? (
        <ClaudeComposer
          key={`send-${n.version}`}
          n={n}
          copy={showCopy}
          onSend={showCopy ? onSendCopyToClaude : onSendToClaude}
          onClose={onCloseAll}
        />
      ) : (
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
          <ExplainButton n={n} onAsked={onAsked} />
          {reportLink && (
            <button
              type="button"
              className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring"
              onClick={(e) => onOpenReport(e, n, reportLink)}
            >
              Full report
            </button>
          )}
          {(canSendToClaude || showCopy) && (
            <button
              type="button"
              className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring"
              onClick={() => setClaudeOpen(true)}
            >
              {showCopy ? COPY_LABEL : 'Send to Claude'}
            </button>
          )}
        </div>
      )}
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

function PrimaryActionButtons({ n, replyHref, draftQuoteUrl, openHref, openLabel, mainActions, keepOpen, busy, busyId, onReply, onOpenReport, onOpen, onTapAction }) {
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
    canSendToClaude, canCopyToClaude, moreOpen, setMoreOpen, detailOpen, setDetailOpen,
    onReply, onRunAction, onDone, onOpenReport, onOpen, onSendToClaude, onSendCopyToClaude, onAsked, keepOpen, doneBusy,
  } = props;
  const [claudeOpen, setClaudeOpen] = useState(false);
  const runner = useRowActionRunner(onRunAction);

  const confirming = runner.confirmId ? actions.find((a) => a.id === runner.confirmId) : null;
  const { mainActions, closeAction } = partitionAdminRowActions(actions);
  // The header's More toggle can close the panel; a closed panel never reopens on the composer.
  if (!moreOpen && claudeOpen) setClaudeOpen(false);
  const closeMore = () => { setClaudeOpen(false); setMoreOpen(false); };
  const errorEl = runner.failed ? <div role="alert" className="admin-bell-error">Couldn&apos;t do that. Try again.</div> : null;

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
          onReply={onReply} onOpenReport={onOpenReport} onOpen={onOpen} onTapAction={runner.tapAction}
        />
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
          canSendToClaude={canSendToClaude} canCopyToClaude={canCopyToClaude}
          onSendToClaude={onSendToClaude} onSendCopyToClaude={onSendCopyToClaude}
          claudeOpen={claudeOpen} setClaudeOpen={setClaudeOpen} onCloseAll={closeMore} onAsked={onAsked}
        />
      )}
      {errorEl}
    </div>
  );
}
