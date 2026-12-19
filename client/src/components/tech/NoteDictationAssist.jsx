import React from 'react';
import { Button } from '../ui';
import { MoneyWarningBanner, SuggestionChips } from '../admin/SmsDictationAssist';

export function joinNoteText(prev, snippet) {
  const base = String(prev || '');
  const add = String(snippet || '').trim();
  if (!add) return base;
  return base.trim() ? `${base.trimEnd()} ${add}` : add;
}

/** Manual retry bar, money warnings, tap-to-fix chips, and guarded Undo/Raw bar for Fast Complete visit notes. */
export default function NoteDictationAssist({ clip, locked = false }) {
  if (!clip) return null;
  const disabled = Boolean(locked || clip.retrying);
  return (
    <>
      {clip.hasPendingRetry ? (
        <div
          className="mt-2 px-3 py-2 bg-amber-50 border border-amber-300 rounded-sm text-ui-label text-amber-950 flex flex-wrap items-center justify-between gap-2"
          role="status"
          data-testid="note-dictation-retry-bar"
        >
          <span>{clip.error || "Couldn't reach Waves — your recording is safe."}</span>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={clip.discardPending}>
              Discard
            </Button>
            <Button type="button" size="sm" variant="primary" loading={clip.retrying || undefined} disabled={disabled} onClick={clip.retryPending}>
              Try again
            </Button>
          </div>
        </div>
      ) : clip.error ? (
        <p className="tech-visit-muted tech-visit-status--warn" role="status">{clip.error}</p>
      ) : null}
      <MoneyWarningBanner
        money={clip.money}
        busy={disabled}
        onApply={clip.applyMoneyChange}
        onDismiss={clip.dismissMoney}
        testId="note-dictation-money-warning"
        heading="Check dictated dollar amount"
      />
      <SuggestionChips
        suggestions={clip.suggestions}
        busy={disabled}
        onApply={clip.applySuggestion}
        onDismiss={clip.dismissSuggestion}
        testId="note-dictation-suggestion-chips"
      />
      {clip.undo && (
        <div className="mt-2 flex items-center gap-3 text-12 text-ink-secondary" data-testid="note-dictation-undo-bar">
          {clip.undo.rawNote != null && (
            <button type="button" className="appearance-none border-0 bg-transparent p-0 cursor-pointer underline hover:text-zinc-900 disabled:opacity-50" disabled={disabled} onClick={clip.useRaw}>
              Use raw text
            </button>
          )}
          <button type="button" className="appearance-none border-0 bg-transparent p-0 cursor-pointer underline hover:text-zinc-900 disabled:opacity-50" disabled={disabled} onClick={clip.undoLast}>
            Undo dictation
          </button>
        </div>
      )}
    </>
  );
}
