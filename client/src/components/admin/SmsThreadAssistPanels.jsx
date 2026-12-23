// admin-ui-standard: v1
import { useRowDialogs } from '../../hooks/useRowDialogs';
import { useEffect, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { formatArrivalWindow2h } from '../../lib/arrivalWindowDisplay';
import { isBrowserOffline, offlineBlockMessage } from '../../lib/adminOfflineCore';

export const EMPTY_THREAD_ASSIST = Object.freeze({ context: null, drafts: [] });

const ASSESSMENTS_ROUTE_PATH = ['', 'admin', 'lawn-assessments'].join('/');
const ASSESSMENT_TYPES = new Set(['lawn', 'pest', 'tree_shrub']);

const QUOTE_STATUS_LABELS = {
  draft: 'Draft',
  sent: 'Sent',
  viewed: 'Viewed',
  scheduled: 'Scheduled',
};

const DRAFT_INTENT_LABELS = {
  photo_triage: 'Photo triage draft',
  estimate_clarify: 'Estimate clarify draft',
};

export function extractThreadAssist(data) {
  return {
    context: data?.threadContext || null,
    drafts: Array.isArray(data?.pendingDrafts) ? data.pendingDrafts : [],
  };
}

export function dropActionedDraft(current, draftId) {
  return {
    context: current?.context || null,
    drafts: (current?.drafts || []).filter((d) => d.id !== draftId),
  };
}

export function applyInlineDraftOutcome(
  draftId,
  outcome,
  { setThreadAssist, setAssistRetry, customer, onSent, loadData, search },
) {
  if (outcome === 'refresh') {
    setAssistRetry?.((n) => n + 1);
    return;
  }
  setThreadAssist((prev) => dropActionedDraft(prev, draftId));
  if (outcome !== 'sent') return;
  if (customer) void onSent?.();
  else void loadData?.(String(search || '').trim(), { refresh: true });
}

// Periodically refreshes the thread supplement while the conversation is open
// and visible so asynchronously generated photo_triage / estimate_clarify
// drafts appear without reopening the thread.
export function useThreadAssistRefresh({ active, toNumber, selectedCustomerId, onRefresh }) {
  const hasRecipient = Boolean(String(toNumber || '').trim() || selectedCustomerId);
  useVisiblePageRefresh(onRefresh, {
    intervalMs: 30_000,
    enabled: Boolean(active && hasRecipient),
  });
}

function formatShortDate(dateStr) {
  if (!dateStr) return '';
  const iso = String(dateStr).slice(0, 10);
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

function formatNextVisitLine(visit) {
  if (!visit) return null;
  const datePart = formatShortDate(visit.scheduledDate);
  const windowPart = formatArrivalWindow2h(visit.windowStart, visit.windowEnd);
  const detail = [datePart, windowPart, visit.serviceType].filter(Boolean).join(', ');
  return detail ? `Next visit: ${detail}` : null;
}

function formatOpenQuoteLine(quote) {
  if (!quote) return null;
  const status = QUOTE_STATUS_LABELS[quote.status] || quote.status || 'Open';
  const monthly = Number(quote.monthlyTotal || 0);
  const onetime = Number(quote.onetimeTotal || 0);
  const amount = monthly > 0
    ? `$${monthly.toFixed(0)}/mo`
    : onetime > 0
      ? `$${onetime.toFixed(0)} one-time`
      : '';
  return `Open quote: ${[status, amount].filter(Boolean).join(' ')}`;
}

export function SmsCustomerContextStrip({ threadContext }) {
  const visitLine = formatNextVisitLine(threadContext?.nextVisit);
  const quoteLine = formatOpenQuoteLine(threadContext?.openQuote);
  if (!visitLine && !quoteLine) return null;
  return (
    <div
      data-testid="sms-context-strip"
      className="mb-3 rounded-sm border border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-zinc-900 u-nums"
    >
      {[visitLine, quoteLine].filter(Boolean).join(' · ')}
    </div>
  );
}

function assessmentHref(draft) {
  const type = draft?.flags?.assessment_type;
  const id = draft?.flags?.assessment_id;
  if (draft?.intent !== 'photo_triage' || !ASSESSMENT_TYPES.has(type) || !id) return null;
  const params = new URLSearchParams({ open: `${type}:${id}` });
  return `${ASSESSMENTS_ROUTE_PATH}?${params.toString()}`;
}

function InlinePendingDraftCard({ draft, busy, onApprove, onRevise, onDismiss }) {
  const [revising, setRevising] = useState(false);
  const [revisedText, setRevisedText] = useState('');
  const canRevise = !(draft.intent === 'photo_triage' && draft.flags?.gauge_version);
  const linkHref = assessmentHref(draft);

  return (
    <div
      data-testid="sms-inline-draft"
      className="mb-3 rounded-sm border border-hairline border-zinc-300 bg-white px-3 py-3 text-14 text-zinc-900"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="font-bold text-zinc-900">
          {DRAFT_INTENT_LABELS[draft.intent] || 'Pending draft'}
        </span>
        {linkHref && (
          <a
            href={linkHref}
            className="text-14 font-bold text-[#065A8C] underline"
          >
            View assessment
          </a>
        )}
      </div>
      {draft.contextSummary && (
        <div
          data-testid="sms-inline-draft-context"
          className="mb-2 rounded-sm border border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-zinc-700"
        >
          <span className="font-bold text-zinc-900">Owner context (not sent): </span>
          {draft.contextSummary}
        </div>
      )}
      <div className="mb-3 whitespace-pre-wrap rounded-sm bg-zinc-50 px-3 py-2 text-14 text-zinc-900">
        {draft.draftResponse}
      </div>
      {revising ? (
        <div className="space-y-2">
          <textarea
            aria-label="Revise draft message"
            rows={3}
            value={revisedText}
            onChange={(e) => setRevisedText(e.target.value)}
            className="w-full rounded-sm border border-hairline border-zinc-300 bg-white px-3 py-2 text-16 text-zinc-900 u-focus-ring"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || !revisedText.trim()}
              onClick={() => onRevise(draft, revisedText.trim())}
              className="rounded-sm border-0 bg-[#065A8C] px-4 text-14 font-bold text-white hover:bg-[#054A73] u-focus-ring disabled:opacity-50"
              style={{ minHeight: 44 }}
            >
              Send revised
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setRevising(false);
                setRevisedText('');
              }}
              className="rounded-sm border border-hairline border-zinc-300 bg-white px-4 text-14 font-bold text-zinc-900 hover:bg-zinc-50 u-focus-ring disabled:opacity-50"
              style={{ minHeight: 44 }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="u-mobile-slider flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onApprove(draft)}
            className="rounded-sm border-0 bg-[#065A8C] px-4 text-14 font-bold text-white hover:bg-[#054A73] u-focus-ring disabled:opacity-50"
            style={{ minHeight: 44 }}
          >
            Approve &amp; send
          </button>
          {canRevise && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setRevising(true);
                setRevisedText(draft.draftResponse || '');
              }}
              className="rounded-sm border border-hairline border-zinc-300 bg-white px-4 text-14 font-bold text-zinc-900 hover:bg-zinc-50 u-focus-ring disabled:opacity-50"
              style={{ minHeight: 44 }}
            >
              Revise
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => onDismiss(draft)}
            className="rounded-sm border border-hairline border-zinc-300 bg-white px-4 text-14 font-bold text-zinc-900 hover:bg-zinc-50 u-focus-ring disabled:opacity-50"
            style={{ minHeight: 44 }}
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}

function useDraftDialogs(drafts, fromNumber, recipientKey, composerDraftId, setError) {
  const { ask, dialog } = useRowDialogs(Array.isArray(drafts) ? drafts : [], (draft) => JSON.stringify([
    fromNumber, recipientKey, composerDraftId, draft.id, draft.recipientPhone, draft.intent,
    draft.draftResponse, draft.contextSummary, draft.flags, draft.updatedAt,
  ]));
  const blockOffline = () => {
    if (!isBrowserOffline()) return false;
    setError(offlineBlockMessage('sms'));
    return true;
  };
  return { ask, dialog, blockOffline };
}

export function SmsInlinePendingDrafts({
  drafts,
  loadedMessageDraft = null,
  fromNumber = '',
  recipientKey = '',
  onActioned,
}) {
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => { setError(''); }, [recipientKey]);

  const composerDraftId = loadedMessageDraft?.id || null;
  const { ask, dialog, blockOffline } = useDraftDialogs(drafts, fromNumber, recipientKey, composerDraftId, setError);
  const list = (Array.isArray(drafts) ? drafts : []).filter((d) => !composerDraftId || d.id !== composerDraftId);
  if (list.length === 0 && !error) return null;

  const runAction = async (draft, outcome, run) => {
    setBusyId(draft.id);
    setError('');
    try {
      await run();
      onActioned?.(draft.id, outcome);
    } catch (err) {
      setError(err?.message || 'Draft action failed');
      // 409/422 can either mean a repriced/updated photo_triage draft released
      // back to pending (PHOTO_TRIAGE_REPRICED / PHOTO_TRIAGE_OFFER_STALE) or
      // a draft already actioned elsewhere. Refresh live server state instead
      // of blindly removing the card.
      if (err?.status === 409 || err?.status === 422) {
        onActioned?.(draft.id, 'refresh');
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleApprove = async (draft) => {
    if (blockOffline()) return;
    const to = draft.recipientPhone || 'the customer';
    const prompt = draft.intent === 'estimate_clarify'
      ? `Send this clarify ask to ${to}? If the customer already answered part of it, only the still-missing questions are sent.`
      : `Send this draft to ${to} as-is?`;
    if (!(await ask(draft, prompt, { confirmLabel: 'Send' })) || blockOffline()) return;
    const payload = fromNumber ? { fromNumber } : {};
    void runAction(draft, 'sent', () => adminFetch(`/admin/drafts/${encodeURIComponent(draft.id)}/approve`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }));
  };

  const handleRevise = async (draft, revisedResponse) => {
    if (blockOffline()) return;
    const to = draft.recipientPhone || 'the customer';
    if (!(await ask(draft, `Send the revised text to ${to}?`, { confirmLabel: 'Send' })) || blockOffline()) return;
    const payload = fromNumber ? { revisedResponse, fromNumber } : { revisedResponse };
    void runAction(draft, 'sent', () => adminFetch(`/admin/drafts/${encodeURIComponent(draft.id)}/revise`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }));
  };

  const handleDismiss = async (draft) => {
    if (!(await ask(draft, 'Dismiss this draft? Nothing is sent.', { confirmLabel: 'Dismiss draft' }))) return;
    void runAction(draft, 'rejected', () => adminFetch(`/admin/drafts/${encodeURIComponent(draft.id)}/reject`, {
      method: 'PUT',
    }));
  };

  return (
    <div>
      {dialog}
      {error && (
        <div role="alert" className="mb-2 text-14 font-bold text-[#C8312F]">
          {error}
        </div>
      )}
      {list.map((draft) => (
        <InlinePendingDraftCard
          key={draft.id}
          draft={draft}
          busy={busyId === draft.id}
          onApprove={handleApprove}
          onRevise={handleRevise}
          onDismiss={handleDismiss}
        />
      ))}
    </div>
  );
}
