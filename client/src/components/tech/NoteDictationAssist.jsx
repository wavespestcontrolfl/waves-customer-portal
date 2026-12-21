// admin-ui-standard: v1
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
          className="waves-dictation-warn mt-2 flex flex-col gap-2 px-3.5 py-2.5 text-ui-body sm:flex-row sm:items-center sm:justify-between"
          role="status"
          data-testid="note-dictation-retry-bar"
        >
          <span>{clip.error || "Couldn't reach Waves — your recording is safe."}</span>
          <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
            <Button type="button" size="sm" variant="primary" loading={clip.retrying || undefined} disabled={disabled} onClick={clip.retryPending}>
              Try again
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={clip.discardPending}>
              Discard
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
        <div className="mt-2 flex flex-wrap items-center gap-2 text-ui-body" data-testid="note-dictation-undo-bar">
          {clip.undo.rawNote != null && (
            <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={clip.useRaw}>
              Use raw text
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={clip.undoLast}>
            Undo dictation
          </Button>
        </div>
      )}
    </>
  );
}
