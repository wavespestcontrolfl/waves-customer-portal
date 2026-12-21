// admin-ui-standard: v1
import { useId, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import AuthenticatedCallAudio from './AuthenticatedCallAudio';

const NOTE_MAX = 500;
const COPY_LABEL = 'Send a copy to Claude (read-only)';
const COPY_HINT = 'Your alert stays in your bell. A locked Claude tab reads a copy and writes a plan for you. It changes nothing.';
const SEND_HINT = 'Moves it out of your bell. A Claude tab opens on the Mac within about 10 minutes.';

// Close-only server actions share identical fenced close + commitment-settle
// behavior with Done (server/services/admin-alert-buttons.js CLOSE_NOTES).
const CLOSE_ACTION_IDS = new Set(['handled', 'called_back']);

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

function MoreMenuPanel({
  n, fullText, detailOpen, onToggleDetail, reportLink, onOpenReport,
  canSendToClaude, canCopyToClaude, onSendToClaude, onSendCopyToClaude,
  claudeOpen, setClaudeOpen, onCloseAll,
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
          {fullText && (
            <button
              type="button"
              aria-expanded={detailOpen}
              className="admin-bell-btn admin-bell-btn--ghost waves-focus-ring"
              onClick={onToggleDetail}
            >
              {detailOpen ? 'Hide full text' : 'Show full text'}
            </button>
          )}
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

function PrimaryActionButtons({ n, replyHref, draftQuoteUrl, mainActions, busy, busyId, onReply, onOpenReport, onTapAction }) {
  const quoteVariant = replyHref ? 'admin-bell-btn--secondary' : 'admin-bell-btn--primary';
  const leadActionIsPrimary = !replyHref && !draftQuoteUrl;
  return (
    <>
      {replyHref && (
        <button
          type="button"
          className="admin-bell-btn admin-bell-btn--primary waves-focus-ring"
          disabled={busy}
          onClick={(e) => onReply?.(e, replyHref)}
        >
          Reply {'\u2192'}
        </button>
      )}
      {draftQuoteUrl && (
        <button
          type="button"
          className={`admin-bell-btn ${quoteVariant} waves-focus-ring`}
          disabled={busy}
          onClick={(e) => onOpenReport(e, n, draftQuoteUrl)}
        >
          Start termite quote
        </button>
      )}
      {mainActions.map((a, idx) => (
        <button
          key={a.id}
          type="button"
          className={`admin-bell-btn ${leadActionIsPrimary && idx === 0 ? 'admin-bell-btn--primary' : 'admin-bell-btn--secondary'} waves-focus-ring`}
          disabled={busy}
          onClick={(e) => onTapAction(e, a)}
        >
          {busyId === a.id ? '\u2026' : a.label}
        </button>
      ))}
    </>
  );
}

function CloseRowButton({ n, closeAction, allowDone, busy, busyId, onTapAction, onDone }) {
  if (closeAction) {
    return (
      <button
        type="button"
        className="admin-bell-btn admin-bell-btn--ghost admin-bell-btn--close waves-focus-ring"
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
      className="admin-bell-btn admin-bell-btn--ghost admin-bell-btn--close waves-focus-ring"
      onClick={(e) => onDone(e, n)}
    >
      Done
    </button>
  );
}

function MoreToggleButton({ moreOpen, onToggle, onClose }) {
  return (
    <button
      type="button"
      aria-expanded={moreOpen}
      aria-label="More actions"
      data-modal-escape-owned={moreOpen ? 'true' : undefined}
      className="admin-bell-btn admin-bell-btn--more waves-focus-ring"
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && moreOpen) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <MoreHorizontal size={16} aria-hidden="true" />
      <span>More</span>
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

function anyTruthy(values) {
  return values.some(Boolean);
}

export default function AdminBellActions(props) {
  const {
    n, actions = [], replyHref, draftQuoteUrl, fullText, reportLink, allowDone,
    canSendToClaude, canCopyToClaude,
    onReply, onRunAction, onDone, onOpenReport, onSendToClaude, onSendCopyToClaude,
  } = props;
  const [moreOpen, setMoreOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [claudeOpen, setClaudeOpen] = useState(false);
  const runner = useRowActionRunner(onRunAction);

  const confirming = runner.confirmId ? actions.find((a) => a.id === runner.confirmId) : null;
  const { mainActions, closeAction } = partitionAdminRowActions(actions);
  const hasMoreItems = anyTruthy([fullText, reportLink, canSendToClaude, canCopyToClaude]);
  const showBar = anyTruthy([replyHref, draftQuoteUrl, mainActions.length, hasMoreItems, closeAction, allowDone]);

  if (!showBar) return null;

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
          n={n} replyHref={replyHref} draftQuoteUrl={draftQuoteUrl}
          mainActions={mainActions} busy={runner.busy} busyId={runner.busyId}
          onReply={onReply} onOpenReport={onOpenReport} onTapAction={runner.tapAction}
        />
        {hasMoreItems && (
          <MoreToggleButton moreOpen={moreOpen} onToggle={() => (moreOpen ? closeMore() : setMoreOpen(true))} onClose={closeMore} />
        )}
        <CloseRowButton
          n={n} closeAction={closeAction} allowDone={allowDone}
          busy={runner.busy} busyId={runner.busyId} onTapAction={runner.tapAction} onDone={onDone}
        />
      </div>
      {moreOpen && hasMoreItems && (
        <MoreMenuPanel
          n={n} fullText={fullText} detailOpen={detailOpen}
          onToggleDetail={() => setDetailOpen((v) => !v)}
          reportLink={reportLink} onOpenReport={onOpenReport}
          canSendToClaude={canSendToClaude} canCopyToClaude={canCopyToClaude}
          onSendToClaude={onSendToClaude} onSendCopyToClaude={onSendCopyToClaude}
          claudeOpen={claudeOpen} setClaudeOpen={setClaudeOpen} onCloseAll={closeMore}
        />
      )}
      {errorEl}
    </div>
  );
}
